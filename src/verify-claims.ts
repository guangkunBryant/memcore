// verify-claims.ts —— v0.3：全量 claims 校验 CLI（mem_read 之外的主动巡检通道）
// 用法：node dist/verify-claims.js [--core-id <id>]
// 校验逻辑同 mem_read：重算证据 hash → 变了标 stale / 对上且曾 stale 标 confirmed / ov:// 跳过
import { parseArgs } from 'node:util';
import { connect } from './db.js';
import { evidenceState, verdictOf } from './claims.js';

const args = parseArgs({ options: { 'core-id': { type: 'string' } } });
const db = await connect();
const q = (t: string, p?: unknown[]) => db.query(t, p);

const coreId = args.values['core-id'] ? parseInt(args.values['core-id'], 10) : null;
const rows = (
  await q(
    `SELECT id, core_id, fact, evidence_uri, evidence_hash, status, checked_at FROM claims
     WHERE status <> 'retracted' ${coreId ? 'AND core_id=$1' : ''} ORDER BY id`,
    coreId ? [coreId] : [],
  )
).rows;

if (!rows.length) {
  console.log('没有待校验的 claims');
  process.exit(0);
}

let match = 0, stale = 0, skipped = 0, flipped = 0;
for (const c of rows) {
  const state = await evidenceState(c.evidence_uri, q);
  const v = verdictOf(state, c.evidence_hash, c.status);
  if (v.verdict === 'skipped') {
    skipped++;
    await q('UPDATE claims SET checked_at=now() WHERE id=$1', [c.id]);
    console.log(` #${c.id} [跳过] core#${c.core_id} ${state.reason}`);
    continue;
  }
  if (v.verdict === 'stale') {
    stale++;
    if (c.status !== 'stale') flipped++;
    await q('UPDATE claims SET status=$1, checked_at=now() WHERE id=$2', ['stale', c.id]);
    console.log(` #${c.id} [STALE] core#${c.core_id} ${c.fact} —— ${state.reason ?? '证据 hash 已变'}`);
  } else {
    match++;
    const next = c.status === 'stale' ? 'confirmed' : c.status;
    if (next !== c.status) flipped++;
    await q('UPDATE claims SET status=$1, checked_at=now() WHERE id=$2', [next, c.id]);
    console.log(` #${c.id} [match] core#${c.core_id} ${c.fact}${next !== c.status ? `（${c.status} → ${next}）` : ''}`);
  }
}
console.log(`\n校验完成：${rows.length} 条 —— match ${match} / stale ${stale} / skipped ${skipped}（状态翻转 ${flipped}）`);
process.exit(0);
