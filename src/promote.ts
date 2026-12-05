// promote.ts —— 精品区的人工通道（守则：升格需人工验收 + 用自己的话重写）
// 用法：
//   node dist/promote.js --list                      浏览暂存区
//   node dist/promote.js --staging-id 3 --by sunzy [--inject] [--summary "..."]
//   node dist/promote.js --staging-id 3 --by sunzy --dry-run   演习，不动库
//   node dist/promote.js --archive-core 5 --by sunzy           衰减降级（软删）
//   node dist/promote.js --inject-core 5 --by sunzy            开/关出口白名单（幂等取反）
import { parseArgs } from 'node:util';
import type { Client } from 'pg';
import { connect } from './db.js';

const args = parseArgs({
  options: {
    list: { type: 'boolean' },
    'staging-id': { type: 'string' },
    'archive-core': { type: 'string' },
    'inject-core': { type: 'string' },
    by: { type: 'string' },
    summary: { type: 'string' },
    inject: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
  },
});
const sid = parseInt(args.values['staging-id'] ?? '0', 10);
const aid = parseInt(args.values['archive-core'] ?? '0', 10);
const iid = parseInt(args.values['inject-core'] ?? '0', 10);

const db: Client = await connect();

const q = (t: string, p?: unknown[]): Promise<{ rows: Record<string, any>[] }> => db.query(t, p);
async function log(actor: string, action: string, table: string, rowId: number | null, detail: string | null): Promise<void> {
  await q('INSERT INTO write_log (actor, action, table_name, row_id, detail) VALUES ($1,$2,$3,$4,$5)', [
    actor,
    action,
    table,
    rowId ?? null,
    detail ?? null,
  ]);
}
const human = (): string => {
  const by = args.values.by;
  if (!by || /^agent/i.test(by)) {
    console.error('拒绝：--by 必须是人名（守则：升格需人工）。agent 请走 mem_stage 进暂存区。');
    process.exit(1);
  }
  return 'human:' + by;
};

if (args.values.list) {
  const rows = (
    await q(`SELECT id, summary, topic, scope, occurrence_count, source_desc, created_at
    FROM staging_memories WHERE status='active' ORDER BY occurrence_count DESC, updated_at DESC`)
  ).rows;
  console.log(`暂存区 ${rows.length} 条（按出现次数排）：`);
  for (const r of rows) {
    console.log(` #${r.id} [${r.topic}/${r.scope}] x${r.occurrence_count} ${r.summary}`);
    console.log(`     来源: ${r.source_desc}`);
  }
  process.exit(0);
}

if (sid) {
  const actor = human();
  const s0 = (await q('SELECT * FROM staging_memories WHERE id=$1', [sid])).rows[0];
  if (!s0) {
    console.error('拒绝：暂存区无此条');
    process.exit(1);
  }
  const summary = args.values.summary ?? s0.summary;
  if (args.values['dry-run']) {
    console.log('[dry-run 演习] 将执行：');
    console.log(`  staging_memories #${s0.id} status: ${s0.status} -> promoted`);
    console.log(`  core_memories 新增: [${s0.topic}/${s0.scope}] ${summary}`);
    console.log(`  inject: ${!!args.values.inject}  promoted_by: ${actor}`);
    process.exit(0);
  }
  // 事务 + 状态守卫：只允许升格 active 条目，天然防并发重复升格
  await q('BEGIN');
  try {
    const claim = await q(
      `UPDATE staging_memories SET status='promoted', updated_at=now()
       WHERE id=$1 AND status='active'
       RETURNING content, summary, topic, scope, source_evidence_id, source_desc`,
      [sid],
    );
    if (!claim.rows.length) {
      await q('ROLLBACK');
      console.error(`拒绝：暂存区 #${sid} 不是 active 状态（已升格或已废弃），不允许重复升格`);
      process.exit(1);
    }
    const s = claim.rows[0];
    const r = await q(
      `INSERT INTO core_memories (content, summary, topic, scope, source_evidence_id, source_desc, promoted_by, inject)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [s.content, summary, s.topic, s.scope, s.source_evidence_id, s.source_desc, actor, !!args.values.inject],
    );
    await log(actor, 'promote', 'core_memories', r.rows[0].id, `from staging #${sid}`);
    await q('COMMIT');
    const back = (await q('SELECT id FROM core_memories WHERE id=$1', [r.rows[0].id])).rows.length === 1;
    console.log(`OK 已升格为精品记忆 #${r.rows[0].id}（读回验证: ${back ? '通过' : '失败'}）`);
    console.log('  提示：守则建议用自己的话重写 content 后再入库——若需修改，先 --archive-core 旧的再重进。');
  } catch (e) {
    await q('ROLLBACK');
    console.error('升格失败已回滚:', e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  process.exit(0);
}

if (aid) {
  const actor = human();
  await q(`UPDATE core_memories SET status='archived' WHERE id=$1`, [aid]);
  await log(actor, 'archive', 'core_memories', aid, 'decay/archive');
  console.log(`OK 精品记忆 #${aid} 已归档（软删，可查回）`);
  process.exit(0);
}

if (iid) {
  const actor = human();
  const r = await q(`UPDATE core_memories SET inject = NOT inject WHERE id=$1 RETURNING id, inject`, [iid]);
  await log(actor, 'inject-toggle', 'core_memories', iid, `inject=${r.rows[0]?.inject}`);
  console.log(`OK 精品记忆 #${iid} 出口白名单 -> ${r.rows[0]?.inject}`);
  process.exit(0);
}

console.error('用法见文件头注释：--list / --staging-id / --archive-core / --inject-core');
process.exit(1);
