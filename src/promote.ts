// promote.ts —— 精品区的人工通道（守则：升格需人工验收 + 用自己的话重写）
// 用法：
//   node dist/promote.js --list                      浏览暂存区
//   node dist/promote.js --staging-id 3 --by sunzy [--inject] [--summary "..."]
//                                                    [--tags "a,b"] [--okf-type Reference]
//   node dist/promote.js --staging-id 3 --by sunzy --dry-run   演习，不动库
//   node dist/promote.js --archive-core 5 --by sunzy           衰减降级（软删）
//   node dist/promote.js --inject-core 5 --by sunzy            开/关出口白名单（幂等取反）
//   node dist/promote.js --direct --content "..." --summary "..." --topic "..." --by sunzy
//                                              [--tags "a,b"] [--okf-type Reference]
//                                              人工直传精品区（跳过暂存区；--evidence-id 挂出处）
//   node dist/promote.js --direct --file notes.txt --summary "..." --topic "..." --by sunzy
//                                              长正文走文件
//   node dist/promote.js --add-claim 5 --claim "事实文本|repo://C:/path/file.ts#L10-L48" --by sunzy
//                                              给精品条目挂 Grounded Claim（v0.3，可重复 --claim）
//   node dist/promote.js --list-claims 5        看某精品条目的 claims
//   node dist/promote.js --retract-claim 2 --by sunzy   退役某条 claim
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { connect } from './db.js';
import { evidenceState } from './claims.js';

const args = parseArgs({
  options: {
    list: { type: 'boolean' },
    'staging-id': { type: 'string' },
    'archive-core': { type: 'string' },
    'inject-core': { type: 'string' },
    direct: { type: 'boolean' },
    content: { type: 'string' },
    file: { type: 'string' },
    summary: { type: 'string' },
    topic: { type: 'string' },
    scope: { type: 'string' },
    tags: { type: 'string' },
    'okf-type': { type: 'string' },
    'evidence-id': { type: 'string' },
    'source-desc': { type: 'string' },
    by: { type: 'string' },
    inject: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    'add-claim': { type: 'string' },
    claim: { type: 'string', multiple: true },
    'list-claims': { type: 'string' },
    'retract-claim': { type: 'string' },
  },
});
const sid = parseInt(args.values['staging-id'] ?? '0', 10);
const aid = parseInt(args.values['archive-core'] ?? '0', 10);
const iid = parseInt(args.values['inject-core'] ?? '0', 10);
const eid = parseInt(args.values['evidence-id'] ?? '0', 10);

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

// ---- v0.3：OKF 字段与 claims 辅助 ----
const normTags = (t: string | undefined): string[] =>
  [...new Set((t || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean))];

// claim 参数格式："事实文本|证据URI"；证据 hash 建立时即快照（Grounded Claims 核心语义）
async function insertClaims(
  coreId: number,
  claimArgs: string[] | undefined,
  actor: string,
): Promise<number> {
  if (!claimArgs?.length) return 0;
  let n = 0;
  for (const c of claimArgs) {
    const sep = c.lastIndexOf('|');
    if (sep <= 0) {
      console.error(`拒绝 claim（格式须为 "事实|证据URI"）：${c}`);
      process.exit(1);
    }
    const fact = c.slice(0, sep).trim();
    const uri = c.slice(sep + 1).trim();
    const state = await evidenceState(uri, (sql, p) => db.query(sql, p));
    if (state.kind === 'repo' && state.current_hash === null) {
      console.error(`拒绝 claim：证据当前不可读（${state.reason}）——不许挂失效证据`);
      process.exit(1);
    }
    const r = await db.query(
      `INSERT INTO claims (core_id, fact, evidence_uri, evidence_hash, status, checked_at, created_by)
       VALUES ($1,$2,$3,$4,'active',now(),$5) RETURNING id`,
      [coreId, fact, uri, state.current_hash, actor],
    );
    console.log(`  claim #${r.rows[0].id} 已挂（${state.kind} 证据，hash 快照${state.skipped ? '，' + state.reason : '已存'}）`);
    n++;
  }
  return n;
}

const OKF_TYPES = ['Reference', 'HowTo', 'Decision', 'Event', 'Person', 'Organization'];
const okfType = (): string => {
  const t = args.values['okf-type']?.trim() || 'Reference';
  if (!OKF_TYPES.includes(t)) {
    console.error(`拒绝：--okf-type 须为 ${OKF_TYPES.join(' / ')}（收到 ${t}）`);
    process.exit(1);
  }
  return t;
};

if (args.values.list) {
  const rows = (
    await q(`SELECT id, summary, topic, scope, tags, occurrence_count, source_desc, created_by, created_at
    FROM staging_memories WHERE status='active' ORDER BY occurrence_count DESC, updated_at DESC`)
  ).rows;
  console.log(`暂存区 ${rows.length} 条（按出现次数排）：`);
  for (const r of rows) {
    console.log(` #${r.id} [${r.topic}/${r.scope}] x${r.occurrence_count} ${r.summary}`);
    const tags = (r.tags ?? []).join(',');
    if (tags) console.log(`     tags: ${tags}`);
    console.log(`     来源: ${r.source_desc}  归因: ${r.created_by}`);
  }
  process.exit(0);
}

// --direct：人工直传精品区（v0.2.1 双通道方案 DESIGN-v0.2.1.md）
// 守则强制点：--by 人名 / 元数据必填 / 出处默认可回放 / evidence 外键 / 重复保护 / 全量留痕
if (args.values.direct) {
  const actor = human();
  const content = (args.values.file ? readFileSync(args.values.file, 'utf8') : args.values.content ?? '').trim();
  const summary = (args.values.summary ?? '').trim();
  const topic = (args.values.topic ?? '').trim();
  const scope = args.values.scope?.trim() || 'general';
  if (!content || !summary || !topic) {
    console.error('拒绝：--direct 需要 --content（或 --file）+ --summary + --topic（守则：无元数据不入库）');
    process.exit(1);
  }
  const sourceDesc = args.values['source-desc']?.trim()
    || `user:对话:${new Date().toISOString().slice(0, 10)}（人工直传）`;
  if (eid && !(await q('SELECT 1 FROM evidence WHERE id=$1', [eid])).rows.length) {
    console.error(`拒绝：--evidence-id ${eid} 在证据区不存在（守则：出处可回放）`);
    process.exit(1);
  }
  const dup = (
    await q(`SELECT id, summary FROM core_memories WHERE status='active' AND content=$1`, [content])
  ).rows[0];
  if (dup) {
    console.error(`拒绝：精品区已有同内容条目 #${dup.id}（${dup.summary}）——不做重复入库`);
    process.exit(1);
  }
  if (args.values['dry-run']) {
    console.log('[dry-run 演习] 将执行：');
    console.log(`  core_memories 直传新增: [${topic}/${scope}] ${summary}`);
    console.log(`  content 长度: ${content.length} 字  evidence: ${eid || '无'}`);
    console.log(`  source_desc: ${sourceDesc}`);
    console.log(`  inject: ${!!args.values.inject}  promoted_by: ${actor}`);
    process.exit(0);
  }
  await q('BEGIN');
  try {
    const r = await q(
      `INSERT INTO core_memories (content, summary, topic, scope, tags, okf_type, verified_at, source_evidence_id, source_desc, promoted_by, created_by, inject)
       VALUES ($1,$2,$3,$4,$5,$6,now(),$7,$8,$9,$10,$11) RETURNING id`,
      [content, summary, topic, scope, normTags(args.values.tags), okfType(), eid || null, sourceDesc, actor, actor, !!args.values.inject],
    );
    const coreId = r.rows[0].id as number;
    await log(actor, 'promote_direct', 'core_memories', coreId, 'direct channel');
    await insertClaims(coreId, args.values.claim, actor);
    await q('COMMIT');
    const back = (await q('SELECT id FROM core_memories WHERE id=$1', [coreId])).rows.length === 1;
    console.log(`OK 已直传为精品记忆 #${coreId}（读回验证: ${back ? '通过' : '失败'}）`);
    console.log(`  inject=${!!args.values.inject}——未开白名单时不进会话开场，检索仍可见；需要注入时用 --inject-core ${coreId}`);
  } catch (e) {
    await q('ROLLBACK');
    console.error('直传失败已回滚:', e instanceof Error ? e.message : String(e));
    process.exit(1);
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
       RETURNING content, summary, topic, scope, tags, source_evidence_id, source_desc, created_by`,
      [sid],
    );
    if (!claim.rows.length) {
      await q('ROLLBACK');
      console.error(`拒绝：暂存区 #${sid} 不是 active 状态（已升格或已废弃），不允许重复升格`);
      process.exit(1);
    }
    const s = claim.rows[0];
    // created_by 继承暂存区首创作者（provenance 归因）；promoted_by 仍是升格人，两者分离
    // v0.3：tags 继承暂存区，--tags 追加人工补充；okf_type 默认 Reference；verified_at=升格核验时间
    const inherited = (s.tags ?? []) as string[];
    const tags = [...new Set([...inherited, ...normTags(args.values.tags)])];
    const r = await q(
      `INSERT INTO core_memories (content, summary, topic, scope, tags, okf_type, verified_at, source_evidence_id, source_desc, promoted_by, created_by, inject)
       VALUES ($1,$2,$3,$4,$5,$6,now(),$7,$8,$9,$10,$11) RETURNING id`,
      [s.content, summary, s.topic, s.scope, tags, okfType(), s.source_evidence_id, s.source_desc, actor, s.created_by || actor, !!args.values.inject],
    );
    const coreId = r.rows[0].id as number;
    await log(actor, 'promote', 'core_memories', coreId, `from staging #${sid}`);
    await insertClaims(coreId, args.values.claim, actor);
    await q('COMMIT');
    const back = (await q('SELECT id FROM core_memories WHERE id=$1', [coreId])).rows.length === 1;
    console.log(`OK 已升格为精品记忆 #${coreId}（读回验证: ${back ? '通过' : '失败'}）`);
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

// ---- v0.3：Grounded Claims 人工通道 ----
if (args.values['add-claim']) {
  const actor = human();
  const coreId = parseInt(args.values['add-claim'], 10);
  const target = (await q('SELECT id, summary FROM core_memories WHERE id=$1', [coreId])).rows[0];
  if (!target) {
    console.error(`拒绝：精品区无 #${coreId}`);
    process.exit(1);
  }
  if (!args.values.claim?.length) {
    console.error('拒绝：--add-claim 需要 --claim "事实|证据URI"（可重复）');
    process.exit(1);
  }
  await q('BEGIN');
  try {
    const n = await insertClaims(coreId, args.values.claim, actor);
    await log(actor, 'add-claim', 'claims', coreId, `${n} claim(s)`);
    await q('COMMIT');
    console.log(`OK 精品记忆 #${coreId}（${target.summary}）新挂 ${n} 条 claim`);
  } catch (e) {
    await q('ROLLBACK');
    console.error('挂 claim 失败已回滚:', e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  process.exit(0);
}

if (args.values['list-claims']) {
  const coreId = parseInt(args.values['list-claims'], 10);
  const rows = (
    await q(`SELECT id, fact, evidence_uri, status, checked_at, created_by FROM claims WHERE core_id=$1 ORDER BY id`, [coreId])
  ).rows;
  console.log(`精品记忆 #${coreId} 共 ${rows.length} 条 claim：`);
  for (const r of rows) {
    console.log(` #${r.id} [${r.status}] ${r.fact}`);
    console.log(`     证据: ${r.evidence_uri}  最近校验: ${r.checked_at ? new Date(r.checked_at).toISOString() : '从未'}  建立: ${r.created_by}`);
  }
  process.exit(0);
}

if (args.values['retract-claim']) {
  const actor = human();
  const cid = parseInt(args.values['retract-claim'], 10);
  const r = await q(`UPDATE claims SET status='retracted' WHERE id=$1 RETURNING id, core_id`, [cid]);
  if (!r.rows.length) {
    console.error(`拒绝：claim #${cid} 不存在`);
    process.exit(1);
  }
  await log(actor, 'retract-claim', 'claims', cid, `core #${r.rows[0].core_id}`);
  console.log(`OK claim #${cid} 已退役（retracted，mem_read 不再返回）`);
  process.exit(0);
}

console.error('用法见文件头注释：--list / --staging-id / --archive-core / --inject-core / --direct / --add-claim / --list-claims / --retract-claim');
process.exit(1);
