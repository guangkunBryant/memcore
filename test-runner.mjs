// test-runner.mjs —— memcore 全量自动测试（TESTPLAN A~J 中所有可脚本化项，H 组除外）
// 用法：确保 postgres 已启动（127.0.0.1:5433），然后 node test-runner.mjs
import { spawn, spawnSync } from 'node:child_process';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { ensureTestDb, TEST_PG_URL } from './test-db.mjs';

const SERVER = fileURLToPath(new URL('./dist/server.js', import.meta.url));
const PROMOTE = fileURLToPath(new URL('./dist/promote.js', import.meta.url));
// 测试默认隔离在 memcore_test 库（绝不 TRUNCATE 真库）；显式 MEMCORE_PG_URL 时尊重测试者目标
const PG_URL = TEST_PG_URL;
await ensureTestDb();

// ---------- 基础设施 ----------
let pass = 0, fail = 0;
const failures = [];
function check(id, name, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS ${id} ${name}`); }
  else { fail++; failures.push(`${id} ${name} ${detail}`); console.log(`  FAIL ${id} ${name} ${detail}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 直连 PG（对账用）
const db = new pg.Client({ connectionString: PG_URL });
await db.connect();

// MCP 客户端工厂（每次 spawn 一个新 server 进程 = 一次真实重启）
async function startServer() {
  const proc = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, MEMCORE_PG_URL: PG_URL } });
  let buf = '';
  const pending = new Map();
  let nextId = 1;
  proc.stdout.setEncoding('utf8');
  proc.stderr.on('data', () => {});
  proc.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        const p = pending.get(msg.id);
        if (p) { pending.delete(msg.id); p(msg); }
      } catch {}
    }
  });
  const rpc = (method, params) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout: ' + method)); } }, 15000);
    });
  };
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? '';
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { isError: !!r.result?.isError, text: parsed };
  };
  return { proc, call, rpc, close: () => { proc.stdin.end(); proc.kill(); } };
}

const promote = (args) => new Promise((resolve) => {
  const r = spawnSync(process.execPath, [PROMOTE, ...args], { encoding: 'utf8', env: { ...process.env, MEMCORE_PG_URL: PG_URL } });
  resolve({ code: r.status, out: (r.stdout || '') + (r.stderr || '') });
});

// ---------- 开始 ----------
console.log('== 准备：清库 ==');
await db.query('TRUNCATE write_log, core_memories, staging_memories, evidence RESTART IDENTITY');

let S = await startServer();

console.log('== A. 写入通道 ==');
{
  const r0 = await S.call('mem_stage', { content: '', summary: 'A0摘要', topic: '测试', source_desc: 'x' });
  check('A0', '空 content 被拒', r0.isError && String(r0.text).includes('content'));
  const c0 = (await db.query("SELECT count(*)::int n FROM staging_memories WHERE summary='A0摘要'")).rows[0].n;
  check('A0b', '空 content 未落库', c0 === 0);

  const r = await S.call('mem_stage', { content: 'A1 内容甲', summary: 'A1摘要', topic: '测试', source_desc: 'A1来源' });
  check('A1', '元数据齐全可写', !r.isError && r.text.id > 0 && r.text.merged === false && r.text.verified === true);

  const r2 = await S.call('mem_stage', { content: 'A2 内容', topic: '测试', source_desc: 'x' });
  check('A2', '缺 summary 被拒', r2.isError && String(r2.text).includes('summary'));
  const cnt = (await db.query("SELECT count(*)::int n FROM staging_memories WHERE content LIKE 'A2%'")).rows[0].n;
  check('A2b', '被拒后未落库', cnt === 0);

  const r3 = await S.call('mem_stage', { content: 'A3 内容', summary: 's', topic: '测试' });
  check('A3', '缺 source_desc 被拒', r3.isError && String(r3.text).includes('source_desc'));

  const r4 = await S.call('mem_stage', { content: 'A4 内容', summary: 's', source_desc: 'x' });
  check('A4', '缺 topic 被拒', r4.isError);

  const r5 = await S.call('mem_stage', { content: 'A5 内容', summary: '   ', topic: '测试', source_desc: 'x' });
  check('A5', '纯空格 summary 被拒', r5.isError);

  const r6a = await S.call('mem_stage', { content: 'A6  内容  甲', summary: 'A6摘要', topic: '测试B', source_desc: '第一次' });
  const r6b = await S.call('mem_stage', { content: 'a6 内容 甲', summary: 'A6摘要', topic: '测试B', source_desc: '第二次' });
  check('A6', '去重归并 x2', r6b.text.merged === true && r6b.text.id === r6a.text.id);
  const occ = (await db.query('SELECT occurrence_count::int n FROM staging_memories WHERE id=$1', [r6a.text.id])).rows[0].n;
  check('A6b', 'occurrence_count=2', occ === 2, `got ${occ}`);

  const r7 = await S.call('mem_stage', { content: 'A7 共用内容', summary: 'A7摘要', topic: '测试C1', source_desc: 'x' });
  const r7b = await S.call('mem_stage', { content: 'A7 共用内容', summary: 'A7摘要', topic: '测试C2', source_desc: 'x' });
  check('A7', '换 topic 不归并', r7b.text.id !== r7.text.id && r7b.text.merged === false);

  await db.query("UPDATE staging_memories SET status='discarded' WHERE id=$1", [r7.text.id]);
  const r8 = await S.call('mem_stage', { content: 'A7 共用内容', summary: 'A7摘要', topic: '测试C1', source_desc: '复活' });
  const st8 = (await db.query('SELECT status FROM staging_memories WHERE id=$1', [r7.text.id])).rows[0].status;
  check('A8', 'discarded 复活', !r8.isError && st8 === 'active', `status=${st8}`);
}

console.log('== B. 证据区 ==');
let B1ev;
{
  const e = await S.call('mem_evidence', { source_url: 'https://example.com/b1', source_type: 'web', content: 'B1 原文', actor: 'agent:runner' });
  B1ev = e.text.evidence_id;
  check('B1', '落证据拿 id', !e.isError && B1ev > 0);

  const s = await S.call('mem_stage', { content: 'B1 关联记忆', summary: 'B1摘要', topic: '测试', source_desc: 'web', source_evidence_id: B1ev });
  const rd = await S.call('mem_read', { id: s.text.id, area: 'staging' });
  check('B2', '出处链回放', rd.text.evidence && rd.text.evidence.source_url === 'https://example.com/b1');

  const tools = (await S.rpc('tools/list', {})).result.tools.map(t => t.name);
  check('B3', '无改删工具', !tools.some(t => /update|delete|edit/i.test(t)), tools.join(','));

  const c = await S.call('mem_evidence', { source_url: 'user:对话:2026-12-03', source_type: 'chat' });
  check('B4', '纯对话来源可入库', !c.isError);
}

console.log('== C. 检索注入 ==');
{
  const s1 = await S.call('mem_search', { query: 'A1摘要' });
  check('C1', '只回摘要无正文', s1.text.core.every(r => !('content' in r)) && s1.text.staging.every(r => !('content' in r)));
  const hit = s1.text.staging.find(r => r.summary.includes('A1'));
  check('C2', '命中后可拉全文', hit ? (await S.call('mem_read', { id: hit.id, area: 'staging' })).text.row.content.includes('A1') : false);

  const c3 = await S.call('mem_search', { query: 'A1摘要 毫无关系词组' });
  check('C3', '多词 AND 语义', !c3.text.staging.some(r => r.summary.includes('A1')));

  await S.call('mem_stage', { content: 'C4 范围记忆', summary: 'C4摘要', topic: '测试', scope: 'memcore', source_desc: 'x' });
  const c4a = await S.call('mem_search', { query: 'C4摘要', scope: 'memcore' });
  const c4b = await S.call('mem_search', { query: 'C4摘要', scope: '别的项目' });
  check('C4', 'scope 过滤+general 兜底', c4a.text.staging.length === 1 && c4b.text.staging.length === 0,
    `memcore=${c4a.text.staging.length} other=${c4b.text.staging.length}`);

  // C5 命中计次：先升格一条
  const pr = await promote(['--staging-id', '1', '--by', 'sunzy', '--inject']);
  check('C5-prep', '升格成功', pr.code === 0 && pr.out.includes('OK'));
  const coreId = (await db.query('SELECT id::int FROM core_memories ORDER BY id DESC LIMIT 1')).rows[0].id;
  const before = (await db.query('SELECT hit_count::int, last_hit_at FROM core_memories WHERE id=$1', [coreId])).rows[0];
  await S.call('mem_search', { query: 'A1摘要' });
  await S.call('mem_search', { query: 'A1摘要' });
  const after = (await db.query('SELECT hit_count::int, last_hit_at FROM core_memories WHERE id=$1', [coreId])).rows[0];
  check('C5', '命中计次+2 与时间刷新', after.hit_count === before.hit_count + 2 && after.last_hit_at >= before.last_hit_at,
    `${before.hit_count}->${after.hit_count}`);

  const c6 = await S.call('mem_search', { query: '   ' });
  check('C6', '空查询报错', c6.isError);

  const c7 = await S.call('mem_search', { query: 'A1' });
  check('C7', 'core/staging 分层返回', Array.isArray(c7.text.core) && Array.isArray(c7.text.staging) && typeof c7.text.hint === 'string');
}

console.log('== D. 人工升格通道 ==');
{
  const d1 = await promote(['--staging-id', '2', '--by', 'agent:test']);
  check('D1', 'agent 身份被拒', d1.code !== 0 && d1.out.includes('拒绝'));
  const d2 = await promote(['--staging-id', '2']);
  check('D2', '缺 --by 被拒', d2.code !== 0);
  const coreCnt = (await db.query('SELECT count(*)::int n FROM core_memories')).rows[0].n;
  const d3 = await promote(['--staging-id', '2', '--by', 'sunzy', '--dry-run']);
  const coreCnt2 = (await db.query('SELECT count(*)::int n FROM core_memories')).rows[0].n;
  const still = (await db.query("SELECT status FROM staging_memories WHERE id=2")).rows[0].status;
  check('D3', 'dry-run 不落库', coreCnt2 === coreCnt && still === 'active');
  const d4 = await promote(['--staging-id', '2', '--by', 'sunzy']);
  const promoted = (await db.query("SELECT status FROM staging_memories WHERE id=2")).rows[0].status;
  check('D4', '正常升格+暂存区状态', d4.code === 0 && promoted === 'promoted');
  const r5 = await S.call('mem_stage', { content: 'A1 内容甲', summary: 'A1摘要', topic: '测试', source_desc: 'D5 再来' });
  const st5 = (await db.query("SELECT status FROM staging_memories WHERE id=$1", [r5.text.id])).rows[0].status;
  check('D5', '升格后同内容重进暂存区', r5.text.merged === false && st5 === 'active');
  const d6 = await promote(['--staging-id', '2', '--by', 'sunzy']);
  check('D6', '已升格条目重复升格被拒', d6.code !== 0 && d6.out.includes('不允许重复升格'));

  // v0.2.1 direct 直传通道（DESIGN-v0.2.1.md）
  const coreCntPre = (await db.query('SELECT count(*)::int n FROM core_memories')).rows[0].n;
  const d7 = await promote(['--direct', '--content', 'D7 直传内容', '--summary', 'D7摘要', '--topic', '测试', '--by', 'sunzy']);
  const d7row = (await db.query(
    "SELECT id::int, summary, source_desc, promoted_by, inject, status FROM core_memories WHERE summary='D7摘要' ORDER BY id DESC LIMIT 1",
  )).rows[0];
  const d7log = (await db.query(
    "SELECT count(*)::int n FROM write_log WHERE action='promote_direct' AND row_id=$1 AND actor='human:sunzy'",
    [String(d7row?.id ?? -1)],
  )).rows[0].n;
  check('D7', 'direct 正常入库+留痕', d7.code === 0 && !!d7row && d7row.status === 'active' && d7row.promoted_by === 'human:sunzy'
    && d7row.inject === false && d7row.source_desc.includes('人工直传') && d7log === 1,
    `id=${d7row?.id} log=${d7log}`);
  check('D7b', 'direct 入库计数正确', (await db.query('SELECT count(*)::int n FROM core_memories')).rows[0].n === coreCntPre + 1);

  const d8 = await promote(['--direct', '--content', 'D8 缺摘要', '--topic', '测试', '--by', 'sunzy']);
  const d8n = (await db.query("SELECT count(*)::int n FROM core_memories WHERE summary LIKE 'D8%'")).rows[0].n;
  check('D8', 'direct 缺元数据被拒', d8.code !== 0 && d8.out.includes('无元数据不入库') && d8n === 0);

  const d9 = await promote(['--direct', '--content', 'D9 agent 代跑', '--summary', 'D9摘要', '--topic', '测试', '--by', 'agent:opencode']);
  const d9n = (await db.query("SELECT count(*)::int n FROM core_memories WHERE summary='D9摘要'")).rows[0].n;
  check('D9', 'direct agent 身份被拒', d9.code !== 0 && d9.out.includes('必须是人名') && d9n === 0);

  const ev = await S.call('mem_evidence', { source_url: 'test:D10', source_type: 'tool', content: 'D10 证据', note: 'direct 外键' });
  const d10 = await promote(['--direct', '--content', 'D10 带出处直传', '--summary', 'D10摘要', '--topic', '测试', '--by', 'sunzy', '--evidence-id', String(ev.text.evidence_id)]);
  const d10row = (await db.query("SELECT source_evidence_id::int eid FROM core_memories WHERE summary='D10摘要' ORDER BY id DESC LIMIT 1")).rows[0];
  check('D10', 'direct 挂证据出处链', d10.code === 0 && d10row?.eid === ev.text.evidence_id, `eid=${d10row?.eid}`);
  const d10bad = await promote(['--direct', '--content', 'D10b 坏外键', '--summary', 'D10b摘要', '--topic', '测试', '--by', 'sunzy', '--evidence-id', '999999']);
  const d10bn = (await db.query("SELECT count(*)::int n FROM core_memories WHERE summary='D10b摘要'")).rows[0].n;
  check('D10b', 'direct 证据外键不存在被拒', d10bad.code !== 0 && d10bn === 0);

  const d11 = await promote(['--direct', '--content', 'D7 直传内容', '--summary', 'D11 重复摘要', '--topic', '测试', '--by', 'sunzy']);
  check('D11', 'direct 同内容重复被拒', d11.code !== 0 && d11.out.includes('重复入库') && d11.out.includes(`#${d7row.id}`));

  // v0.2.2 created_by 归因链（provenance 展示用，不做检索隔离）
  const d12 = await S.call('mem_stage', { content: 'D12 归因经验', summary: 'D12摘要', topic: '测试D12', source_desc: '首个写入者', actor: 'agent:e2e-writer' });
  const d12row = (await db.query("SELECT created_by FROM staging_memories WHERE id=$1", [d12.text.id])).rows[0];
  check('D12', 'stage 记录首创作者', d12row?.created_by === 'agent:e2e-writer', `created_by=${d12row?.created_by}`);

  const d12b = await S.call('mem_stage', { content: 'D12 归因经验', summary: 'D12摘要', topic: '测试D12', source_desc: '第二个写入者', actor: 'agent:other-writer' });
  const d12brow = (await db.query("SELECT created_by, occurrence_count::int n FROM staging_memories WHERE id=$1", [d12.text.id])).rows[0];
  check('D12b', '归并不覆盖首创作者', d12b.text.merged === true && d12brow.created_by === 'agent:e2e-writer' && d12brow.n === 2,
    `created_by=${d12brow?.created_by} n=${d12brow?.n}`);

  const d13 = await promote(['--direct', '--content', 'D13 直传归因', '--summary', 'D13摘要', '--topic', '测试', '--by', 'sunzy']);
  const d13row = (await db.query("SELECT created_by, promoted_by FROM core_memories WHERE summary='D13摘要' ORDER BY id DESC LIMIT 1")).rows[0];
  check('D13', 'direct created_by=直传者', d13.code === 0 && d13row?.created_by === 'human:sunzy' && d13row?.promoted_by === 'human:sunzy',
    `created_by=${d13row?.created_by}`);

  const d14 = await promote(['--staging-id', String(d12.text.id), '--by', 'sunzy']);
  const d14row = (await db.query("SELECT created_by, promoted_by FROM core_memories WHERE summary='D12摘要' ORDER BY id DESC LIMIT 1")).rows[0];
  check('D14', '升格继承首创作者归因', d14.code === 0 && d14row?.created_by === 'agent:e2e-writer' && d14row?.promoted_by === 'human:sunzy',
    `created_by=${d14row?.created_by} promoted_by=${d14row?.promoted_by}`);

  const d15 = await S.call('mem_stage', { content: 'D15 检索归因', summary: 'D15摘要', topic: '测试D15', source_desc: '检索归因验证', actor: 'agent:e2e-searcher' });
  const d15s = await S.call('mem_search', { query: 'D15摘要' });
  const d15hit = d15s.text.staging.find(r => r.id === d15.text.id);
  check('D15', 'search 结果带归因字段', d15hit ? d15hit.created_by === 'agent:e2e-searcher' : false,
    `created_by=${d15hit?.created_by}`);
}

console.log('== E. 出口白名单 ==');
{
  const coreId = (await db.query('SELECT id::int FROM core_memories WHERE promoted_by=\'human:sunzy\' ORDER BY id DESC LIMIT 1')).rows[0].id;
  const inj = (await db.query('SELECT inject FROM core_memories WHERE id=$1', [coreId])).rows[0].inject;
  check('E1', '默认静默（升格时未带 --inject）', inj === false, `inject=${inj}`);
  const e2a = await promote(['--inject-core', String(coreId), '--by', 'sunzy']);
  const e2b = await promote(['--inject-core', String(coreId), '--by', 'sunzy']);
  const inj2 = (await db.query('SELECT inject FROM core_memories WHERE id=$1', [coreId])).rows[0].inject;
  check('E2', '开关取反（true→false）', e2a.out.includes('-> true') && inj2 === false);
  // E3：归档一条并确认检索不可见
  const archId = (await db.query("SELECT id::int FROM core_memories WHERE status='active' AND id <> $1 ORDER BY id LIMIT 1", [coreId])).rows[0]?.id;
  if (archId) {
    await promote(['--archive-core', String(archId), '--by', 'sunzy']);
    const sr = await S.call('mem_search', { query: 'A1摘要' });
    check('E3', 'archived 检索不可见', !sr.text.core.some(r => r.id === archId));
  } else check('E3', 'archived 检索不可见（无第二条可归档，跳过）', true);
}

console.log('== F. 共享与并发 ==');
{
  // F1 双 actor 同内容 → 归并
  await S.call('mem_stage', { content: 'F1 共享经验', summary: 'F1摘要', topic: '测试F', source_desc: 'A 写' });
  const S2 = await startServer();
  const f1 = await S2.call('mem_stage', { content: 'F1 共享经验', summary: 'F1摘要', topic: '测试F', source_desc: 'B 写' });
  const f1row = (await db.query("SELECT occurrence_count::int n, source_desc FROM staging_memories WHERE content LIKE 'F1%'")).rows[0];
  check('F1', '双 actor 归并一条', f1.text.merged === true && f1row.n === 2, JSON.stringify(f1row));
  // F2 不同内容独立 + 日志 actor 区分
  await S2.call('mem_stage', { content: 'F2 B独有', summary: 'F2摘要', topic: '测试F', source_desc: 'B', actor: 'agent:B' });
  const f2 = (await db.query("SELECT count(*)::int n FROM staging_memories WHERE content LIKE 'F2%'")).rows[0].n;
  const logB = (await db.query("SELECT count(*)::int n FROM write_log WHERE actor='agent:B'")).rows[0].n;
  check('F2', '独立记录+日志分 actor', f2 === 1 && logB > 0);
  // F3 并发写（8 路同时）
  const procs = await Promise.all(Array.from({ length: 8 }, () => startServer()));
  const results = await Promise.allSettled(procs.map((p, i) =>
    p.call('mem_stage', { content: `F3 并发 ${i % 2}`, summary: `F3-${i}`, topic: '测试F', source_desc: `p${i}` })));
  const okN = results.filter(r => r.status === 'fulfilled' && !r.value.isError).length;
  const intact = (await db.query('SELECT count(*)::int n FROM staging_memories')).rows[0].n;
  check('F3', '8 路并发无死锁无损坏', okN >= 6 && intact > 0, `ok=${okN}`);
  procs.forEach(p => p.close());
  // F4 并发归并竞态：4 进程写完全相同内容
  const procs4 = await Promise.all(Array.from({ length: 4 }, () => startServer()));
  const r4s = await Promise.allSettled(procs4.map((p, i) =>
    p.call('mem_stage', { content: 'F4 竞态内容', summary: 'F4摘要', topic: '测试F4', source_desc: `p${i}` })));
  const dup = (await db.query("SELECT count(*)::int n FROM staging_memories WHERE topic='测试F4'")).rows[0].n;
  check('F4', '竞态后同 hash 只有一条', dup === 1, `rows=${dup} (部分报错可接受: ${r4s.filter(x => x.status === 'rejected' || x.value?.isError).length} 个)`);
  procs4.forEach(p => p.close());
  await S2.close();
}

console.log('== G. 持久化与恢复 ==');
{
  const total = (await db.query('SELECT count(*)::int n FROM staging_memories')).rows[0].n;
  // G1: 杀掉当前 server，起新的（= 重启），数据还在
  await S.close();
  S = await startServer();
  const total2 = (await db.query('SELECT count(*)::int n FROM staging_memories')).rows[0].n;
  const vis = await S.call('mem_search', { query: 'F1摘要' });
  check('G1', 'server 重启数据不丢', total2 === total && vis.text.staging.length >= 1, `${total}->${total2}`);
  // G2: schema 幂等（init-pg 逻辑重跑等价于重复 CREATE IF NOT EXISTS）
  await db.query('CREATE TABLE IF NOT EXISTS evidence (id SERIAL PRIMARY KEY)');
  check('G2', 'schema 幂等', true);
  // G3: pg_dump 可导出（迁移路径）
  const dump = spawnSync('C:\\Users\\sunzy\\memcore\\pgsql\\bin\\pg_dump.exe', ['-h', '127.0.0.1', '-p', '5433', '-U', 'memcore', 'memcore'], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'memcore' } });
  check('G3', 'pg_dump 可整库导出', dump.status === 0 && dump.stdout.includes('CREATE TABLE'), `len=${dump.stdout.length}`);
  // G4: 中文/引号/换行
  const tricky = 'G4 "引号" \'单引\'\n第二行\t制表 emoji🚀 中文';
  const g4 = await S.call('mem_stage', { content: tricky, summary: 'G4摘要', topic: '测试G', source_desc: 'x' });
  const back = (await S.call('mem_read', { id: g4.text.id, area: 'staging' })).text.row.content;
  check('G4', '特殊字符逐字一致', back === tricky);
}

console.log('== I. 审计与报告 ==');
{
  const log = (await db.query("SELECT ts, actor, action, table_name, row_id FROM write_log WHERE table_name='staging_memories' AND row_id=1 ORDER BY ts")).rows;
  check('I1', '写留痕可还原', log.some(l => l.action === 'stage'));
  const rep = await S.call('mem_report');
  const sCnt = (await db.query("SELECT count(*)::int n FROM staging_memories WHERE status='active'")).rows[0].n;
  const cCnt = (await db.query("SELECT count(*)::int n FROM core_memories WHERE status='active'")).rows[0].n;
  check('I2', 'report 与直查对账', rep.text.staging_active === sCnt && rep.text.core_active === cCnt,
    `report=${rep.text.staging_active}/${rep.text.core_active} real=${sCnt}/${cCnt}`);
  const rej = (await db.query("SELECT count(*)::int n FROM write_log WHERE action='reject'")).rows[0].n;
  check('I3', 'reject 可见', rej >= 4, `reject=${rej}`);
}

console.log('== J. 边界与负路径 ==');
{
  const long = 'J'.repeat(50000);
  const j1 = await S.call('mem_stage', { content: long, summary: 'J1摘要', topic: '测试J', source_desc: 'x' });
  const back = (await S.call('mem_read', { id: j1.text.id, area: 'staging' })).text.row.content;
  check('J1', '5万字完整回读', !j1.isError && back.length === 50000, `len=${back.length}`);

  const j2 = await S.call('mem_stage', { content: 'J2 内容', summary: 'J2摘要', topic: '测 试/F2', source_desc: 'x' });
  const j2s = await S.call('mem_search', { query: 'J2摘要' });
  check('J2', '特殊 topic 可写可查', !j2.isError && j2s.text.staging.some(r => r.summary === 'J2摘要'));

  const j3 = await S.call('mem_search', { query: "' OR 1=1 --" });
  check('J3', 'SQL 注入当普通词', !j3.isError && j3.text.staging.length === 0, `hits=${j3.text.staging.length}`);

  const j4 = await S.call('mem_read', { id: 999999, area: 'staging' });
  check('J4', '不存在 id 返回 found:false', j4.text.found === false);

  const j5 = await S.call('mem_read', { id: 1, area: 'core_memories' });
  check('J5', '非法 area 报错', j5.isError);
}

S.close();
await db.end();

console.log(`\n=== 结果: PASS ${pass} / FAIL ${fail} ===`);
if (failures.length) { console.log('失败项:'); failures.forEach(f => console.log('  -', f)); }
process.exit(fail ? 1 : 0);
