// remote-w.mjs —— 远程库停机-重启韧性（W3/W4/W5 的跨机变体）
// server 在 Windows 本机跑，连 1.248 的 docker PG（经 ssh 隧道）；用 ssh 停/起远端容器
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('./dist/server.js', import.meta.url));
const REMOTE_URL = process.env.REMOTE_PG_URL || 'postgres://memcore:memcore@127.0.0.1:15433/memcore';
const SSH = ['-o', 'BatchMode=yes', 'root@192.168.1.248'];
const sshRun = (cmd) => spawnSync('ssh', [...SSH, cmd], { encoding: 'utf8' });

let pass = 0, fail = 0; const failures = [];
const check = (id, name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS ${id} ${name}`); }
  else { fail++; failures.push(`${id} ${name} ${detail}`); console.log(`  FAIL ${id} ${name} ${detail}`); }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function startServer(pgUrl) {
  const proc = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, MEMCORE_PG_URL: pgUrl } });
  let buf = ''; const pending = new Map(); let nextId = 1;
  proc.stdout.setEncoding('utf8');
  proc.stderr.on('data', () => {});
  proc.on('exit', (c) => { console.log(`  [server exit code=${c}]`); for (const p of pending.values()) p({ timeout: true }); pending.clear(); });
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
  return { rpc, call, exited: () => proc.exitCode !== null || proc.killed, close: () => { try { proc.stdin.end(); } catch {} proc.kill(); } };
}

const S = startServer(REMOTE_URL);
await S.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });

await S.call('mem_stage', { content: 'RW 幸存内容', summary: 'RW摘要', topic: '远程停机', source_desc: 'x' });
const before = await S.call('mem_search', { query: 'RW摘要' });
const nBefore = before.text.staging?.length ?? 0;

console.log('== RW. 远程库停机-重启韧性（docker stop/start on 1.248） ==');
{
  sshRun(`docker stop memcore-pg`);
  await sleep(2000);
  const down = await S.call('mem_search', { query: 'RW摘要' });
  check('RW1', '停库期间查询报错（server 不崩不超时假死）', down.isError === true, JSON.stringify(down.text).slice(0, 80));
  const ping = await S.rpc('ping', {});
  check('RW2', '停库期间 server 进程存活', !!ping.result && !S.exited());

  sshRun(`docker start memcore-pg`);
  let up = false;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    sshRun(`docker exec memcore-pg pg_isready -U memcore`); // 探活
    const t = await S.call('mem_search', { query: 'RW摘要' });
    if (!t.isError) { up = true; break; }
  }
  check('RW3', '容器重启后 server 自愈（池重建连接）', up);
  const after = await S.call('mem_search', { query: 'RW摘要' });
  check('RW4', '重启后数据完整', (after.text.staging?.length ?? 0) === nBefore && nBefore >= 1, `${nBefore}->${after.text.staging?.length}`);
}

S.close();
console.log(`\n=== 远程停机韧性: PASS ${pass} / FAIL ${fail} ===`);
if (failures.length) { console.log('失败项:'); failures.forEach(f => console.log('  -', f)); }
process.exit(fail ? 1 : 0);
