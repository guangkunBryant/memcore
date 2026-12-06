// 冒烟测试：以 MCP 客户端身份把 server 全工具链跑一遍（隔离在 memcore_test 库，不碰真库）
import { spawn } from 'node:child_process';
import { ensureTestDb, TEST_PG_URL } from './test-db.mjs';

await ensureTestDb();
const proc = spawn(process.execPath, [new URL('./dist/server.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, MEMCORE_PG_URL: TEST_PG_URL } });
let buf = '';
const pending = new Map();
let nextId = 1;

proc.stdout.setEncoding('utf8');
proc.stdout.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  }
});
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout: ' + method)); } }, 15000);
  });
}
const call = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = r.result?.content?.[0]?.text ?? JSON.stringify(r);
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { isError: !!r.result?.isError, text: parsed };
};

(async () => {
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  console.log('initialize:', init.result.serverInfo);
  await rpc('notifications/initialized', {}).catch(() => {});
  const tl = await rpc('tools/list', {});
  console.log('tools:', tl.result.tools.map(t => t.name).join(', '));

  const ev = await call('mem_evidence', { source_url: 'https://example.com/post-1', source_type: 'web', content: '示例原文', actor: 'agent:smoketest' });
  console.log('mem_evidence:', JSON.stringify(ev.text));

  const st1 = await call('mem_stage', { content: '构建失败先跑 bun run check --lint 定位', summary: '构建失败先跑 check --lint', topic: '构建', source_desc: 'example.com/post-1', source_evidence_id: ev.text.evidence_id, actor: 'agent:smoketest' });
  console.log('mem_stage #1:', JSON.stringify(st1.text));
  const st2 = await call('mem_stage', { content: '构建失败先跑 bun run check --lint 定位', summary: '构建失败先跑 check --lint', topic: '构建', source_desc: '第二次出现', actor: 'agent:smoketest' });
  console.log('mem_stage 去重合并:', JSON.stringify(st2.text));

  const bad = await call('mem_stage', { content: '没有元数据的记忆', summary: '', topic: '测试', source_desc: '', actor: 'agent:smoketest' });
  console.log('守则拒绝路径:', bad.isError, JSON.stringify(bad.text));

  const sr = await call('mem_search', { query: '构建 lint', actor: 'agent:smoketest' });
  console.log('mem_search:', JSON.stringify(sr.text.core), 'staging hits:', sr.text.staging.length);

  const rd = await call('mem_read', { id: st1.text.id, area: 'staging', actor: 'agent:smoketest' });
  console.log('mem_read 出处链:', JSON.stringify(rd.text.evidence));

  const rep = await call('mem_report', { actor: 'agent:smoketest' });
  console.log('mem_report: evidence=%d staging=%d core=%d 高频候选=%d',
    rep.text.evidence, rep.text.staging_active, rep.text.core_active, rep.text.升格候选_暂存区高频.length);

  proc.stdin.end();
  process.exit(0);
})().catch(e => { console.error('SMOKE FAIL:', e.message); process.exit(1); });
