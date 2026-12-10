// memcore MCP server v0.2 —— 守则的强制点（TypeScript 版）
// 五个工具：mem_evidence / mem_stage / mem_search / mem_read / mem_report
// 刻意没有：写精品区、删除、UPDATE 证据区 —— 工具面里不存在的操作，agent 做不了
// 底座：真 PostgreSQL（连接见 db.ts；schema 由 init-pg 建）
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { pool } from './db.js';
import { evidenceState, verdictOf } from './claims.js';

const db: Pool = pool();
db.on('error', () => {}); // Postgres 断连/重启时不让未处理 error 事件炸掉 server，池会在下次查询时重建连接
await db.query('SELECT 1'); // 启动即验连（连不上直接崩，不静默降级）

// ---------- 工具参数类型 ----------
type SourceType = 'web' | 'chat' | 'doc' | 'tool' | 'other';

interface MemEvidenceArgs {
  source_url: string;
  source_type: SourceType;
  content?: string;
  note?: string;
}
interface MemStageArgs {
  content: string;
  summary?: string;
  topic?: string;
  scope?: string;
  tags?: string[] | string;
  source_desc?: string;
  source_evidence_id?: number;
  actor?: string;
}
interface MemSearchArgs {
  query: string;
  scope?: string;
}
interface MemReadArgs {
  id: number;
  area: 'core' | 'staging' | 'evidence';
}
type MemReportArgs = Record<string, never>;

// ---------- 工具定义 ----------
interface ToolDef<A> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: ToolDef<never>[] = [
  {
    name: 'mem_evidence',
    description: '写证据区（append-only，原始素材+出处）。任何记忆入库前，来源可先落这里。',
    inputSchema: {
      type: 'object',
      required: ['source_url', 'source_type'],
      properties: {
        source_url: { type: 'string', description: '出处链接；纯对话来源写 user:对话:<日期>' },
        source_type: { type: 'string', enum: ['web', 'chat', 'doc', 'tool', 'other'] },
        content: { type: 'string', description: '原始素材原文（可空）' },
        note: { type: 'string' },
        actor: { type: 'string', description: '调用方标识，如 agent:pi-v03' },
      },
    },
  },
  {
    name: 'mem_stage',
    description:
      '写暂存区（AI 自动沉淀的唯一入口）。守则四问先行：一次性指令/猜测/无出处的内容不要调本工具。精品区没有工具通道，升格走人工 promote。',
    inputSchema: {
      type: 'object',
      required: ['content', 'summary', 'topic', 'source_desc'],
      properties: {
        content: { type: 'string', description: '记忆正文' },
        summary: { type: 'string', description: '一行摘要（必填，索引载体）' },
        topic: { type: 'string', description: '主题归类，如 构建/凭据/偏好' },
        scope: { type: 'string', description: '适用范围，默认 general；限定某项目/环境时写明' },
        tags: {
          oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }],
          description: '受控标签（v0.3 结构化检索字段）：数组或逗号分隔字符串，如 ["promote","白名单"]',
        },
        source_desc: { type: 'string', description: '来源描述（必填，无元数据不入库）' },
        source_evidence_id: { type: 'integer', description: '证据区条目 id（有则填）' },
        actor: { type: 'string', description: '调用方标识，如 agent:pi-v03' },
      },
    },
  },
  {
    name: 'mem_search',
    description:
      '查记忆索引。只返回 summary（一行一条），命中后用 mem_read 拉全文。精品区命中会计次（衰减依据）。v0.3：tags 命中的条目排在前面。',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        scope: { type: 'string' },
        actor: { type: 'string', description: '调用方标识，如 agent:pi-v03' },
      },
    },
  },
  {
    name: 'mem_read',
    description:
      '按 id 拉全文（含出处链）。area: core | staging | evidence。v0.3：读 core 时自动校验该条 claims（hash 比对，过期会标 stale）。',
    inputSchema: {
      type: 'object',
      required: ['id', 'area'],
      properties: {
        id: { type: 'integer' },
        area: { type: 'string', enum: ['core', 'staging', 'evidence'] },
        actor: { type: 'string', description: '调用方标识，如 agent:pi-v03' },
      },
    },
  },
  {
    name: 'mem_report',
    description: '库况报告：各区数量、暂存区高频候选（升格素材）、精品区未开白名单清单、claims 校验统计。',
    inputSchema: {
      type: 'object',
      properties: { actor: { type: 'string', description: '调用方标识，如 agent:pi-v03' } },
    },
  },
];

// ---------- 工具实现 ----------
const norm = (s: string | null | undefined): string => (s || '').replace(/\s+/g, ' ').trim();
const hash = (s: string): string =>
  createHash('sha256').update(norm(s).toLowerCase()).digest('hex').slice(0, 32);

// tags 归一：数组逐个清洗；字符串按逗号/空白拆。空数组 → NULL（存 '{}' 也可，统一 NULL 由 DEFAULT 兜底）
function normTags(t: string[] | string | undefined): string[] {
  const raw = Array.isArray(t) ? t : String(t ?? '').split(/[,，\s]+/);
  return [...new Set(raw.map((x) => norm(x)).filter(Boolean))];
}

async function log(actor: string, action: string, table: string, rowId: number | null, detail: string | null): Promise<void> {
  await db.query('INSERT INTO write_log (actor, action, table_name, row_id, detail) VALUES ($1,$2,$3,$4,$5)', [
    actor,
    action,
    table,
    rowId ?? null,
    detail ?? null,
  ]);
}

type QueryResult = { rows: Record<string, any>[] };

async function memEvidence(p: MemEvidenceArgs, actor: string): Promise<{ evidence_id: number; verified: boolean }> {
  const r: QueryResult = await db.query(
    'INSERT INTO evidence (source_url, source_type, content, note) VALUES ($1,$2,$3,$4) RETURNING id',
    [p.source_url, p.source_type, p.content ?? null, p.note ?? null],
  );
  const id = r.rows[0].id as number;
  await log(actor, 'stage', 'evidence', id, p.source_url);
  return { evidence_id: id, verified: true };
}

async function memStage(p: MemStageArgs, actor: string): Promise<{ id: number; merged: boolean; verified: boolean }> {
  // 结构类守则：无元数据不入库 —— content/summary / source_desc 缺失直接拒绝
  if (!norm(p.content)) {
    await log(actor, 'reject', 'staging_memories', null, 'empty content');
    throw new Error('守则拒绝：content 为空');
  }
  const entries: [string, string | undefined][] = [
    ['summary', p.summary],
    ['source_desc', p.source_desc],
    ['topic', p.topic],
  ];
  for (const [k, v] of entries) {
    if (!norm(v)) {
      await log(actor, 'reject', 'staging_memories', null, `missing ${k}`);
      throw new Error(`守则拒绝：缺少 ${k}（无元数据不入库）`);
    }
  }
  // 原子归并：并发写同内容时由 PG 唯一索引兜底（ON CONFLICT 升计数），不靠先查后插
  // created_by 只在首次插入时落（归并不覆盖）——保留首创作者归因
  const h = hash(p.content);
  const tags = normTags(p.tags);
  const r: QueryResult = await db.query(
    `INSERT INTO staging_memories (content, summary, topic, scope, tags, source_evidence_id, source_desc, content_hash, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (content_hash, topic) WHERE status <> 'promoted'
     DO UPDATE SET occurrence_count = staging_memories.occurrence_count + 1,
                   status = 'active', updated_at = now()
     RETURNING id, (xmax = 0) AS inserted`,
    [p.content, norm(p.summary), p.topic, norm(p.scope) || 'general', tags, p.source_evidence_id ?? null, p.source_desc, h, actor],
  );
  const id = r.rows[0].id as number;
  const inserted = r.rows[0].inserted as boolean;
  const merged = !inserted;
  // 验货再说成了：写后读回确认
  const back: QueryResult = await db.query('SELECT id FROM staging_memories WHERE id=$1', [id]);
  await log(actor, 'stage', 'staging_memories', id, merged ? 'merged' : 'new');
  return { id, merged, verified: back.rows.length === 1 };
}

async function memSearch(
  p: MemSearchArgs,
  actor: string,
): Promise<{ hint: string; core: Record<string, any>[]; staging: Record<string, any>[] }> {
  const words = [...new Set(norm(p.query).split(/\s+/).filter(Boolean))];
  if (!words.length) throw new Error('query 为空');
  const params: string[] = [];
  if (p.scope) params.push(p.scope);
  const likeIdx: number[] = [];
  for (const w of words) {
    params.push('%' + w + '%');
    likeIdx.push(params.length);
  }
  // 摘要/正文多词 AND（v0.2 语义不动）
  const likeAnd = likeIdx.map((i) => `(summary ILIKE $${i} OR content ILIKE $${i})`).join(' AND ');
  // tags 任一词命中即算（v0.3 新增，缓解摘要措辞敏感的漏召回）
  const tagOr = likeIdx
    .map((i) => `EXISTS (SELECT 1 FROM unnest(COALESCE(tags, ARRAY[]::text[])) g WHERE g ILIKE $${i})`)
    .join(' OR ');
  const where = `((${likeAnd}) OR (${tagOr}))`;
  const scopeClause = p.scope ? `AND (scope = $1 OR scope = 'general')` : '';
  const tagRank = `CASE WHEN (${tagOr}) THEN 1 ELSE 0 END`;
  const coreRows = (
    await db.query(
      `SELECT id, summary, topic, scope, inject, tags, (${tagRank}) AS tag_match FROM core_memories
       WHERE status='active' ${scopeClause} AND ${where}
       ORDER BY tag_match DESC, id ASC`,
      params,
    )
  ).rows;
  for (const row of coreRows) {
    await db.query('UPDATE core_memories SET last_hit_at = now(), hit_count = hit_count + 1 WHERE id = $1', [row.id]);
  }
  const stagingRows = (
    await db.query(
      `SELECT id, summary, topic, occurrence_count, created_by, tags, (${tagRank}) AS tag_match FROM staging_memories
       WHERE status='active' ${scopeClause} AND ${where}
       ORDER BY tag_match DESC, occurrence_count DESC`,
      params,
    )
  ).rows;
  await log(actor, 'search', 'core_memories', null, p.query);
  return {
    hint: '只回了 summary；要正文用 mem_read。core.inject=false 的条目表示未开主动注入白名单。tag_match=1 表示 tags 命中（排在前面）。',
    core: coreRows,
    staging: stagingRows,
  };
}

async function memRead(
  p: MemReadArgs,
  actor: string,
): Promise<{
  found: boolean;
  row?: Record<string, any>;
  evidence?: Record<string, any> | string | null;
  claims?: Record<string, any>[];
  claims_hint?: string;
}> {
  const table = { core: 'core_memories', staging: 'staging_memories', evidence: 'evidence' }[p.area];
  if (!table) throw new Error('area 必须是 core|staging|evidence');
  const r: QueryResult = await db.query(`SELECT * FROM ${table} WHERE id=$1`, [p.id]);
  if (!r.rows.length) return { found: false };
  let source: Record<string, any> | null = null;
  const row = r.rows[0];
  if (row.source_evidence_id) {
    const e: QueryResult = await db.query('SELECT id, source_url, source_type FROM evidence WHERE id=$1', [
      row.source_evidence_id,
    ]);
    source = e.rows[0] ?? null;
  }
  // v0.3：读 core 时自动校验该条全部 claims（hash 比对）——E2E 可观测点：
  // 控制端改掉 claim 指向的源文件后，下次 mem_read 应报 stale
  let claims: Record<string, any>[] | undefined;
  let claimsHint: string | undefined;
  if (p.area === 'core') {
    const cs: QueryResult = await db.query(
      `SELECT id, fact, evidence_uri, evidence_hash, status, checked_at FROM claims
       WHERE core_id=$1 AND status <> 'retracted' ORDER BY id`,
      [p.id],
    );
    claims = [];
    for (const c of cs.rows) {
      const state = await evidenceState(c.evidence_uri, (sql, params) => db.query(sql, params));
      const v = verdictOf(state, c.evidence_hash, c.status);
      let changed = false;
      if (v.nextStatus && v.nextStatus !== c.status) {
        await db.query('UPDATE claims SET status=$1, checked_at=now() WHERE id=$2', [v.nextStatus, c.id]);
        changed = true;
      } else {
        await db.query('UPDATE claims SET checked_at=now() WHERE id=$1', [c.id]);
      }
      claims.push({
        id: c.id,
        fact: c.fact,
        evidence_uri: c.evidence_uri,
        status: v.nextStatus ?? c.status,
        was_status: c.status,
        verdict: v.verdict,
        changed,
        reason: state.reason,
      });
    }
    if (claims.length) {
      const staleN = claims.filter((x) => x.status === 'stale').length;
      claimsHint = staleN
        ? `⚠ ${staleN}/${claims.length} 条 claim 已过期（stale）——引用本记忆前先核对证据`
        : `${claims.length} 条 claim 校验通过`;
    }
  }
  await log(actor, 'read', table, p.id, null);
  return { found: true, row, evidence: source ?? row.source_desc ?? null, claims, claims_hint: claimsHint };
}

async function memReport(_p: MemReportArgs, actor: string): Promise<Record<string, unknown>> {
  const c = async (sql: string): Promise<number> => (await db.query(sql)).rows[0].n;
  const report: Record<string, unknown> = {
    evidence: await c('SELECT count(*)::int n FROM evidence'),
    staging_active: await c(`SELECT count(*)::int n FROM staging_memories WHERE status='active'`),
    core_active: await c(`SELECT count(*)::int n FROM core_memories WHERE status='active'`),
    core_injectable: await c(`SELECT count(*)::int n FROM core_memories WHERE status='active' AND inject=true`),
    升格候选_暂存区高频: (
      await db.query(
        `SELECT id, summary, topic, occurrence_count, source_desc, created_by FROM staging_memories
         WHERE status='active' AND occurrence_count > 1 ORDER BY occurrence_count DESC LIMIT 10`,
      )
    ).rows,
    claims: {
      by_status: (
        await db.query(`SELECT status, count(*)::int n FROM claims GROUP BY status ORDER BY status`)
      ).rows,
      stale_明细: (
        await db.query(
          `SELECT id, core_id, fact, evidence_uri FROM claims WHERE status='stale' ORDER BY id LIMIT 10`,
        )
      ).rows,
      最近校验: (
        await db.query(
          `SELECT id, core_id, status, checked_at FROM claims WHERE checked_at IS NOT NULL ORDER BY checked_at DESC LIMIT 5`,
        )
      ).rows,
    },
    最近写入: (
      await db.query('SELECT ts, actor, action, table_name, row_id FROM write_log ORDER BY ts DESC LIMIT 15')
    ).rows,
  };
  await log(actor, 'report', 'write_log', null, null);
  return report;
}

// ---------- MCP stdio（newline-delimited JSON-RPC）----------
const SERVER_INFO = { name: 'memcore', version: '0.3.0' } as const;

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: any;
}

type Handler = (p: any, actor: string) => Promise<unknown>;
const impl: Record<string, Handler> = {
  mem_evidence: memEvidence,
  mem_stage: memStage,
  mem_search: memSearch,
  mem_read: memRead,
  mem_report: memReport,
};

function ok(id: RpcMessage['id'], result: unknown): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function err(id: RpcMessage['id'], code: number, message: string): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d: string) => {
  buf += d;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    handle(line).catch((e: Error) => console.error('[memcore]', e.message));
  }
});
process.stdin.on('end', () => process.exit(0));

async function handle(line: string): Promise<void> {
  let msg: RpcMessage;
  try {
    msg = JSON.parse(line) as RpcMessage;
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return ok(id, {
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      instructions:
        'memcore 是共享持久记忆库（精品经验与行为记忆）。检索纪律：用户问到「之前/记住/约定/口令/经验/怎么解决的」类问题时，必须先调 mem_search——其他记忆源（OpenViking/自动注入）命中不代表 memcore 没有，两边是独立库；mem_search 命中后用 mem_read 拉全文再回答。写入纪律（报告制 + 二次确认）：默认不自动写库，收尾时向用户报告一句「这次的 <经验> 要入库吗？」等人拍板——用户说记，agent 备好全文与元数据、向用户展示正文做二次确认，用户确认后 agent 受托代跑 promote.js --direct --by <用户名>（write_log 归因受托执行）；用户说先攒着，才调 mem_stage 进待定箱（无元数据不入库、密钥不入库）。未经展示全文的用户确认，不得代跑 direct。',
    });
  }
  if (method === 'notifications/initialized' || method?.startsWith('notifications/')) return;
  if (method === 'tools/list') {
    return ok(id, {
      tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    });
  }
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return err(id, -32602, `unknown tool: ${params?.name}`);
    const fn = impl[tool.name];
    const actor: string = params?.arguments?.actor ?? 'agent:unknown';
    try {
      const result = await fn({ ...params.arguments }, actor);
      return ok(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return ok(id, { content: [{ type: 'text', text: 'ERROR: ' + message }], isError: true });
    }
  }
  if (method === 'ping') return ok(id, {});
  return err(id, -32601, 'method not found: ' + method);
}
