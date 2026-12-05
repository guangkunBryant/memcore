// shared-test.mjs —— 跨机共享记忆测试（真双机双 MCP server 共用一个中心库）
// 拓扑：Windows 本机 agent ──ssh隧道(15433)──> 1.248 docker PG(5433) <──本机回环── 1.248 上的真 MCP server
// 中心库 = 1.248 的 PG；两个 agent 各自是真实的 MCP server 进程。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('./dist/server.js', import.meta.url));
const REMOTE_URL = process.env.REMOTE_PG_URL || 'postgres://memcore:memcore@127.0.0.1:15433/memcore'; // 经 ssh 隧道
const SSH_TARGET = 'root@192.168.1.248';

let pass = 0, fail = 0; const failures = [];
const check = (id, name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS ${id} ${name}`); }
  else { fail++; failures.push(`${id} ${name} ${detail}`); console.log(`  FAIL ${id} ${name} ${detail}`); }
};

// 把一个子进程（本地 node 或 ssh 远端 node）包装成 MCP 客户端
function mcpClient(proc) {
  let buf = ''; const pending = new Map(); let nextId = 1;
  proc.stdout.setEncoding('utf8');
  proc.stderr.on('data', () => {});
  proc.on('exit', () => { for (const p of pending.values()) p({ timeout: true }); pending.clear(); });
  proc.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      try { const msg = JSON.parse(line); const p = pending.get(msg.id); if (p) { pending.delete(msg.id); p(msg); } } catch {}
    }
  });
  const rpc = (method, params) => {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      try { proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); } catch { resolve({ timeout: true }); }
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ timeout: true }); } }, 20000);
    });
  };
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    if (r.timeout) return { isError: true, text: 'TIMEOUT' };
    const text = r.result?.content?.[0]?.text ?? '';
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { isError: !!r.result?.isError, text: parsed };
  };
  return { rpc, call, close: () => { try { proc.stdin.end(); } catch {} try { proc.kill(); } catch {} } };
}

const local = mcpClient(spawn(process.execPath, [SERVER], {
  stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, MEMCORE_PG_URL: REMOTE_URL },
}));
// 1.248 上的真 agent：ssh 拉起远端 node 跑同一个 server.mjs，连远端回环的 docker PG
const remote = mcpClient(spawn('ssh', ['-o', 'BatchMode=yes', SSH_TARGET,
  `cd /opt/memcore && MEMCORE_PG_URL=postgres://memcore:memcore@127.0.0.1:5433/memcore node dist/server.js`],
  { stdio: ['pipe', 'pipe', 'pipe'] }));

const init = { protocolVersion: '2024-11-05', capabilities: {} };
const li = await local.rpc('initialize', init);
const ri = await remote.rpc('initialize', init);
check('S0', '双机 MCP server 均完成 initialize', !!li.result && !!ri.result, `local=${!!li.result} remote=${!!ri.result}`);
if (!li.result || !ri.result) { console.log('远端 server 无法启动，终止'); local.close(); remote.close(); process.exit(1); }

// 清中心库（1.248）
const sshRemote = (cmd) => new Promise((resolve) => {
  const r = spawn('ssh', ['-o', 'BatchMode=yes', SSH_TARGET, cmd], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; r.stdout.on('data', d => out += d); r.stderr.on('data', d => out += d);
  r.on('close', () => resolve(out));
});
await sshRemote(`docker exec memcore-pg psql -U memcore -d memcore -c "TRUNCATE write_log, core_memories, staging_memories, evidence RESTART IDENTITY"`);

console.log('== S. 跨机共享记忆（Windows agent ↔ 1.248 agent，共用 1.248 中心库） ==');
{
  // S1 本机 agent 写 → 1.248 agent 检索可见
  await local.call('mem_stage', { content: 'S1 本机 agent 的共享经验', summary: 'S1摘要', topic: '跨机', source_desc: 'win agent', actor: 'agent:win-local' });
  const s1 = await remote.call('mem_search', { query: 'S1摘要', actor: 'agent:node-248' });
  check('S1', '本机写→1.248 检索可见', s1.text.staging?.some(r => r.summary === 'S1摘要'), JSON.stringify(s1.text).slice(0, 100));

  // S2 1.248 agent 写 → 本机 agent 检索可见
  await remote.call('mem_stage', { content: 'S2 1.248 agent 的共享经验', summary: 'S2摘要', topic: '跨机', source_desc: '248 agent', actor: 'agent:node-248' });
  const s2 = await local.call('mem_search', { query: 'S2摘要', actor: 'agent:win-local' });
  check('S2', '1.248 写→本机检索可见', s2.text.staging?.some(r => r.summary === 'S2摘要'), JSON.stringify(s2.text).slice(0, 100));

  // S3 双机写同内容 → 跨机归并 occurrence=2（第二个 agent 拿到 merged=true 且同 id）
  const a = await local.call('mem_stage', { content: 'S3 双机共建经验', summary: 'S3摘要', topic: '跨机', source_desc: 'win', actor: 'agent:win-local' });
  const b = await remote.call('mem_stage', { content: 'S3 双机共建经验', summary: 'S3摘要', topic: '跨机', source_desc: '248', actor: 'agent:node-248' });
  const occ = (await sshRemote(`docker exec memcore-pg psql -U memcore -d memcore -tAc "SELECT occurrence_count FROM staging_memories WHERE summary='S3摘要'"`)).trim();
  check('S3', '跨机同内容归并×2', b.text.merged === true && b.text.id === a.text.id && occ === '2',
    `merged=${b.text.merged} id=${a.text.id}/${b.text.id} occ=${occ}`);

  // S4 双机 actor 在 write_log 可区分
  const actors = await sshRemote(`docker exec memcore-pg psql -U memcore -d memcore -tAc "SELECT DISTINCT actor FROM write_log WHERE action='stage'"`);
  check('S4', 'write_log 双机 actor 可区分', actors.includes('agent:win-local') && actors.includes('agent:node-248'), actors.trim().replace(/\n/g, ','));

  // S5 双向时延采样（信息性，不做硬阈值）
  const t0 = Date.now();
  await local.call('mem_stage', { content: `S5 时延探针 win ${t0}`, summary: 'S5win', topic: '跨机', source_desc: 'x' });
  const dtWin = Date.now() - t0;
  const t1 = Date.now();
  await remote.call('mem_stage', { content: `S5 时延探针 248 ${t1}`, summary: 'S5-248', topic: '跨机', source_desc: 'x' });
  const dt248 = Date.now() - t1;
  check('S5', '双向写入均完成', dtWin < 20000 && dt248 < 20000, `win=${dtWin}ms 248=${dt248}ms`);
  console.log(`  [info] 本机→中心库(经隧道) ${dtWin}ms；1.248 本地→中心库 ${dt248}ms`);

  // S6 出处链跨机可回放：本机写带 evidence，1.248 端 mem_read 拉全文+出处
  const ev = await local.call('mem_evidence', { source_url: 'https://example.com/shared-src', source_type: 'web', content: 'S6 证据原文', actor: 'agent:win-local' });
  const s6 = await local.call('mem_stage', { content: 'S6 带出处的跨机记忆', summary: 'S6摘要', topic: '跨机', source_desc: 'web', source_evidence_id: ev.text.evidence_id, actor: 'agent:win-local' });
  const rd = await remote.call('mem_read', { id: s6.text.id, area: 'staging', actor: 'agent:node-248' });
  check('S6', '出处链跨机可回放', rd.text.row?.content?.includes('S6 带出处的跨机记忆') && rd.text.evidence?.source_url === 'https://example.com/shared-src',
    JSON.stringify(rd.text).slice(0, 120));
}

local.close(); remote.close();
console.log(`\n=== 跨机共享: PASS ${pass} / FAIL ${fail} ===`);
if (failures.length) { console.log('失败项:'); failures.forEach(f => console.log('  -', f)); }
process.exit(fail ? 1 : 0);
