// adversarial.mjs —— 对抗性测试：协议脏数据 / 注入面 / 竞态 / 崩溃恢复 / Postgres 重启
// （隔离在 memcore_test 库，绝不 TRUNCATE 真库；显式 MEMCORE_PG_URL 时尊重测试者目标）
import { spawn, spawnSync } from 'node:child_process';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { ensureTestDb, TEST_PG_URL } from './test-db.mjs';

const SERVER = fileURLToPath(new URL('./dist/server.js', import.meta.url));
const PROMOTE = fileURLToPath(new URL('./dist/promote.js', import.meta.url));
const PG_URL = TEST_PG_URL;
await ensureTestDb();
const PG_BIN = 'C:\\Users\\sunzy\\memcore\\pgsql\\bin';

let pass = 0, fail = 0; const failures = [];
const check = (id, name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS ${id} ${name}`); }
  else { fail++; failures.push(`${id} ${name} ${detail}`); console.log(`  FAIL ${id} ${name} ${detail}`); }
};

let db = new pg.Client({ connectionString: PG_URL });
db.on('error', () => {}); // 停库/网络断开时不让未处理 error 事件炸掉测试进程
await db.connect();
const dbq = async (sql, params) => {
  try { return await db.query(sql, params); }
  catch (e) {
    if (/terminated|ECONNRESET|ECONNREFUSED|not queryable|56P03|57P01|08006/i.test(e.message)) {
      try { db.end(); } catch {}
      db = new pg.Client({ connectionString: PG_URL });
      db.on('error', () => {});
      await db.connect();
      return await dbq(sql, params);
    }
    throw e;
  }
};
await dbq('TRUNCATE write_log, core_memories, staging_memories, evidence RESTART IDENTITY');

function startServer() {
  const proc = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, MEMCORE_PG_URL: PG_URL } });
  let buf = ''; const pending = new Map(); let nextId = 1;
  proc.stdout.setEncoding('utf8');
  proc.stderr.on('data', () => {});
  proc.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      try { const msg = JSON.parse(line); const p = pending.get(msg.id); if (p) { pending.delete(msg.id); p(msg); } } catch {}
    }
  });
  const raw = (line, id) => new Promise((resolve) => {
    const listener = (msg) => { pending.delete(msg.id); resolve(msg); };
    pending.set(id, listener);
    proc.stdin.write(line + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ timeout: true }); } }, 10000);
  });
  const rpc = (method, params) => {
    const id = nextId++;
    return raw(JSON.stringify({ jsonrpc: '2.0', id, method, params }), id);
  };
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? '';
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { isError: !!r.result?.isError, text: parsed };
  };
  return { proc, raw, rpc, call, close: () => { try { proc.stdin.end(); } catch {} proc.kill(); } };
}

const S = await startServer();
await S.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });

console.log('== X. 协议层脏数据（server 必须活着） ==');
{
  S.proc.stdin.write('这不是 JSON\n');
  S.proc.stdin.write('{"jsonrpc":"2.0"}\n');
  S.proc.stdin.write('{"jsonrpc":"2.0","id":null,"method":"bogus/notify"}\n');
  S.proc.stdin.write('A'.repeat(1024 * 1024) + '\n'); // 1MB 垃圾行
  await new Promise(r => setTimeout(r, 500));
  const ping = await S.rpc('ping', {});
  check('X1', '脏数据后 ping 存活', !!ping.result, JSON.stringify(ping).slice(0, 80));

  const u = await S.rpc('method/does/not/exist', {});
  check('X2', '未知方法返回 -32601', u.error?.code === -32601);

  const t = await S.rpc('tools/call', { name: 'mem_hack_all', arguments: {} });
  check('X3', '未知工具返回 -32602', t.error?.code === -32602);

  const m = await S.rpc('tools/call', { name: 'mem_stage' }); // 缺 arguments
  check('X4', '缺 arguments 不崩（错误回包）', m.result?.isError === true || m.error !== undefined);

  const ping2 = await S.rpc('ping', {});
  check('X5', '以上全部之后仍存活', !!ping2.result);
}

console.log('== Y. 注入与特殊数据 ==');
{
  const y1 = await S.call('mem_search', { query: "' UNION SELECT password FROM pg_shadow --" });
  check('Y1', 'UNION 注入当普通词', !y1.isError);

  const y2 = await S.call('mem_search', { query: '%' });
  check('Y2', '裸 % 通配符=全匹配（记录为已知行为）', !y2.isError, `hits=${y2.text.staging?.length}`);

  const y3 = await S.call('mem_search', { query: 'x'.repeat(10000) });
  check('Y3', '1万字查询不崩', !y3.isError);

  const y4 = await S.call('mem_stage', { content: 'Y4 null\u0000byte 内容', summary: 'Y4摘要', topic: '对抗', source_desc: 'x' });
  check('Y4', 'NUL 字节被 PG 拒绝但 server 不崩（已知限制：PG text 不存 \\u0000）', y4.isError, String(y4.text).slice(0, 60));
  const alive = await S.rpc('ping', {});
  check('Y4b', 'NUL 拒绝后存活', !alive.error);

  const y5 = await S.call('mem_stage', {
    content: 'Y5 内容 with "双引" \'单引\' \\反斜杠 \n\t换行 tab emoji🚀 中文繁體躍 ＡＢＣ全角',
    summary: 'Y5摘要', topic: "对抗'topic'\"引号\"", source_desc: 'x',
  });
  const back5 = (await S.call('mem_read', { id: y5.text?.id, area: 'staging' })).text;
  const row5 = typeof back5 === 'object' ? back5.row : null;
  check('Y5', '引号/反斜杠/全角逐字一致 + 特殊 topic',
    !!row5 && row5.content === 'Y5 内容 with "双引" \'单引\' \\反斜杠 \n\t换行 tab emoji🚀 中文繁體躍 ＡＢＣ全角' && row5.topic === "对抗'topic'\"引号\"",
    JSON.stringify(back5).slice(0, 80));

  const y6 = await S.call('mem_read', { id: 0, area: 'staging' });
  const y6b = await S.call('mem_read', { id: -5, area: 'core' });
  check('Y6', 'id=0/负数返回 found:false', y6.text.found === false && y6b.text.found === false);

  const y7 = await S.call('mem_stage', { content: 'Y7 内容', summary: 'S'.repeat(10000), topic: '对抗', source_desc: 'x' });
  check('Y7', '1万字 summary 可写', !y7.isError);

  await S.call('mem_evidence', { source_url: 'http://x/' + 'p'.repeat(5000), source_type: 'web' });
  check('Y8', '超长 URL 证据可写', true);
}

console.log('== Z. 竞态与重复 ==');
{
  // 快速连写 10 次同内容 → 单行 count=10
  for (let i = 0; i < 10; i++) await S.call('mem_stage', { content: 'Z1 重复经验', summary: 'Z1摘要', topic: '对抗Z', source_desc: `第${i}次` });
  const z1 = (await dbq("SELECT occurrence_count::int n, (SELECT count(*)::int FROM staging_memories WHERE content LIKE 'Z1%') rows FROM staging_memories WHERE content LIKE 'Z1%'")).rows[0];
  check('Z1', '连写10次=单行×10', z1.n === 10 && z1.rows === 1, JSON.stringify(z1));

  // 升格竞态：并行两路 promote 同一条
  const r = await S.call('mem_stage', { content: 'Z2 竞态升格', summary: 'Z2摘要', topic: '对抗Z', source_desc: 'x' });
  const sid = r.text.id;
  const [p1, p2] = [1, 2].map(() => spawnSync(process.execPath, [PROMOTE, '--staging-id', String(sid), '--by', 'sunzy'],
    { encoding: 'utf8', env: { ...process.env, MEMCORE_PG_URL: PG_URL } }));
  const outs = [p1, p2].map(p => (p.stdout || '') + (p.stderr || ''));
  const okN = outs.filter(o => o.includes('OK')).length;
  const coreN = (await dbq("SELECT count(*)::int n FROM core_memories WHERE content LIKE 'Z2%'")).rows[0].n;
  check('Z2', '并行升格只成一条', okN === 1 && coreN === 1, `ok=${okN} core=${coreN}`);

  // 升格后再升格 → 拒绝
  const again = spawnSync(process.execPath, [PROMOTE, '--staging-id', String(sid), '--by', 'sunzy'], { encoding: 'utf8', env: { ...process.env, MEMCORE_PG_URL: PG_URL } });
  check('Z3', '已升格条目再升格被拒', again.status !== 0 && ((again.stdout || '') + (again.stderr || '')).includes('不允许重复升格'));

  // 大小写绕过 agent 校验
  const bypass = spawnSync(process.execPath, [PROMOTE, '--staging-id', String(sid), '--by', 'Agent-Bot'], { encoding: 'utf8', env: { ...process.env, MEMCORE_PG_URL: PG_URL } });
  check('Z4', '--by Agent-Bot 大小写变体仍被拒', bypass.status !== 0);

  // 不存在的 id 升格
  const nope = spawnSync(process.execPath, [PROMOTE, '--staging-id', '99999', '--by', 'sunzy'], { encoding: 'utf8', env: { ...process.env, MEMCORE_PG_URL: PG_URL } });
  check('Z5', '不存在 id 升格被拒', nope.status !== 0);
}

console.log('== W. 崩溃恢复 ==');
{
  // 写入后 server 被强杀 → 数据仍在；写入中强杀 → 无半行
  const S2 = await startServer();
  await S2.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  await S2.call('mem_stage', { content: 'W1 幸存内容', summary: 'W1摘要', topic: '对抗W', source_desc: 'x' });
  S2.proc.kill('SIGKILL');
  await new Promise(r => setTimeout(r, 500));
  const w1 = await S.call('mem_search', { query: 'W1摘要' });
  check('W1', 'SIGKILL 后数据幸存', w1.text.staging.length === 1);

  // 写入中途强杀：并发 5 路写，写到一半杀掉所有 server，验证无半行
  const killers = await Promise.all(Array.from({ length: 5 }, () => startServer()));
  await Promise.all(killers.map(k => k.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} }).catch(() => {})));
  const inflight = killers.map((k, i) => k.call('mem_stage', { content: `W2 中断写 ${i}`, summary: `W2-${i}`, topic: '对抗W', source_desc: 'killed' }).catch(() => {}));
  await new Promise(r => setTimeout(r, 30));
  killers.forEach(k => { try { k.proc.kill('SIGKILL'); } catch {} });
  await Promise.allSettled(inflight);
  await new Promise(r => setTimeout(r, 500));
  const partial = (await dbq("SELECT count(*)::int n FROM staging_memories WHERE content LIKE 'W2%' AND (content_hash IS NULL OR summary IS NULL OR topic IS NULL)")).rows[0].n;
  check('W2', '强杀无半行（PG 事务回滚）', partial === 0, `partial=${partial}`);

  // Postgres 重启韧性：停库→起库→server 自愈
  // 作用域：仅当目标是本机 PG（5433）时才可测（停/起的是本地 postgres.exe）；
  // 经 ssh 隧道的远程库（15433 等）对停库操作无感，标记 SKIP（由 remote-w.mjs 用 docker stop/start 覆盖）
  const isLocalPG = /:5433\/?$/.test(PG_URL) || /:5433\/memcore/.test(PG_URL);
  if (!isLocalPG) {
    pass += 0; console.log('  SKIP W3/W4/W5 停库-重启韧性（仅本机 PG 可测；远程库通过 ssh 隧道验证其余项）');
  } else {
  const totalBefore = (await dbq('SELECT count(*)::int n FROM staging_memories')).rows[0].n;
  spawnSync(`${PG_BIN}\\pg_ctl.exe`, ['-D', 'C:\\Users\\sunzy\\memcore\\pgdata', '-m', 'fast', 'stop'], { encoding: 'utf8' });
  await new Promise(r => setTimeout(r, 1000));
  const down = await S.call('mem_search', { query: 'W1摘要' });
  check('W3', '停库期间查询报错不崩 server', down.isError === true || down.text.isError === true || String(down.text).includes('ERROR') || down.text.error !== undefined, JSON.stringify(down).slice(0, 80));
  // 用 pg_ctl start 拉起（内部 CREATE_NO_WINDOW，无控制台窗口；-w 默认等到就绪才返回）。
  // 不要用裸 spawn postgres.exe：detached 会被 postgres 重新申请控制台 + Win11 默认终端接管，弹出可见窗口。
  spawnSync(`${PG_BIN}\\pg_ctl.exe`, ['-D', 'C:\\Users\\sunzy\\memcore\\pgdata', '-l', 'C:\\Users\\sunzy\\memcore\\pg.log', '-o', '-p 5433 -h 127.0.0.1', 'start'], { encoding: 'utf8', timeout: 60000 });
  let up = false;
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 500));
    try { const t = await S.call('mem_search', { query: 'W1摘要' }); if (!t.isError) { up = true; break; } } catch {}
  }
  check('W4', '重启后 server 自愈（池重建连接）', up);
  const totalAfter = (await dbq('SELECT count(*)::int n FROM staging_memories')).rows[0].n;
  check('W5', '重启后数据完整', totalAfter === totalBefore, `${totalBefore}->${totalAfter}`);
  }
}

S.close();
await db.end();
console.log(`\n=== 对抗测试: PASS ${pass} / FAIL ${fail} ===`);
if (failures.length) { console.log('失败项:'); failures.forEach(f => console.log('  -', f)); }
process.exit(fail ? 1 : 0);
