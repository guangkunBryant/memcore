// export-wiki.ts —— v0.3：core 区 → OKF v0.2 wiki 目录（吸收 OpenWiki 输出格式）
// 用法：node dist/export-wiki.js [--out <dir>]（默认 <repo>/wiki）
// 产物：<out>/<topic>/<id>-<slug>.md（OKF frontmatter）+ <out>/.claims/<同名>.json（claims sidecar）+ index.md
// 导出后可 npx openwiki visualize <dir> 得到图谱阅读器（只读）。
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from './db.js';

const args = parseArgs({ options: { out: { type: 'string' } } });
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const OUT = args.values.out ? args.values.out : join(ROOT, 'wiki');

const db = await connect();
const q = (t: string, p?: unknown[]) => db.query(t, p);

const slug = (s: string): string =>
  s.replace(/[\\/:*?"<>|#%&{}$!'@+`=]/g, '').replace(/\s+/g, '-').slice(0, 40) || 'untitled';
const pad = (n: number): string => String(n).padStart(3, '0');
const yaml = (s: string | null | undefined): string => JSON.stringify(s ?? '');

interface ClaimRow {
  id: number; fact: string; evidence_uri: string; evidence_hash: string | null;
  status: string; checked_at: Date | null; created_by: string;
}

const cores = (
  await q(
    `SELECT id, content, summary, topic, scope, tags, okf_type, verified_at,
            source_evidence_id, source_desc, promoted_by, created_by, promoted_at,
            hit_count, last_hit_at
     FROM core_memories WHERE status='active' ORDER BY topic, id`,
  )
).rows;

if (!cores.length) {
  console.log('精品区没有 active 条目，无事可导出');
  process.exit(0);
}

// 出处链：source_evidence_id → evidence.source_url
const evidenceUrls = new Map<number, string>();
if (cores.some((c: any) => c.source_evidence_id)) {
  for (const r of (await q('SELECT id, source_url FROM evidence')).rows) {
    evidenceUrls.set(r.id, r.source_url);
  }
}

// 每条 core 的 claims
const claimsByCore = new Map<number, ClaimRow[]>();
for (const r of (await q(`SELECT id, core_id, fact, evidence_uri, evidence_hash, status, checked_at, created_by FROM claims WHERE status <> 'retracted' ORDER BY id`)).rows) {
  const list = claimsByCore.get(r.core_id) ?? [];
  list.push(r);
  claimsByCore.set(r.core_id, list);
}

const now = new Date().toISOString();
let pages = 0;
let claimsTotal = 0;
const byTopic = new Map<string, { file: string; title: string }[]>();

for (const c of cores) {
  const dir = slug(c.topic);
  const name = `${pad(c.id)}-${slug(c.summary)}`;
  const rel = `${dir}/${name}.md`;
  const sources: string[] = [];
  if (c.source_evidence_id && evidenceUrls.has(c.source_evidence_id)) {
    sources.push(`  - uri: ${yaml(evidenceUrls.get(c.source_evidence_id)!)}`);
    sources.push(`    kind: memcore-evidence`);
  }
  sources.push(`  - uri: ${yaml(c.source_desc ?? '')}`);
  sources.push(`    kind: source-desc`);
  const tags = (c.tags ?? []).length ? (c.tags as string[]) : [c.topic];
  const fm = [
    '---',
    `okf_version: "0.2"`,
    `type: ${yaml(c.okf_type ?? 'Reference')}`,
    `title: ${yaml(c.summary)}`,
    `description: ${yaml((c.content ?? '').slice(0, 120))}`,
    `tags: [${tags.map(yaml).join(', ')}]`,
    `sources:`,
    ...sources,
    `generated: { by: memcore-export, at: ${yaml(now)} }`,
    `verified: { at: ${yaml(c.verified_at ? new Date(c.verified_at).toISOString() : null)}, by: ${yaml(c.promoted_by)} }`,
    '---',
    '',
    c.content,
    '',
    '---',
    `- memcore id: #${c.id}  主题: ${c.topic}  范围: ${c.scope}`,
    `- 升格: ${c.promoted_by} @ ${new Date(c.promoted_at).toISOString()}  命中: ${c.hit_count} 次（最近 ${c.last_hit_at ? new Date(c.last_hit_at).toISOString() : '无'}）`,
    `- 溯源: ${c.source_desc}${c.source_evidence_id ? `（evidence #${c.source_evidence_id}: ${evidenceUrls.get(c.source_evidence_id) ?? '缺失'}）` : ''}`,
    '',
  ].join('\n');

  mkdirSync(join(OUT, dir), { recursive: true });
  writeFileSync(join(OUT, rel), fm, 'utf8');

  // claims sidecar（OpenWiki .claims 约定：页面路径 .md → .json）
  const claims = claimsByCore.get(c.id) ?? [];
  if (claims.length) {
    const sidecar = {
      page: rel,
      okf_version: '0.2',
      claims: claims.map((k) => ({
        id: `memcore-claim-${k.id}`,
        fact: k.fact,
        evidence: [{ uri: k.evidence_uri, hash: k.evidence_hash }],
        status: k.status,
        checked_at: k.checked_at ? new Date(k.checked_at).toISOString() : null,
        created_by: k.created_by,
      })),
    };
    const scDir = join(OUT, '.claims', dir);
    mkdirSync(scDir, { recursive: true });
    writeFileSync(join(scDir, `${name}.json`), JSON.stringify(sidecar, null, 2), 'utf8');
    claimsTotal += claims.length;
  }
  const list = byTopic.get(c.topic) ?? [];
  list.push({ file: rel, title: c.summary });
  byTopic.set(c.topic, list);
  pages++;
}

// index.md
const index = [
  '---',
  `okf_version: "0.2"`,
  `type: Reference`,
  `title: "memcore 精品记忆库导出"`,
  `description: "memcore core 区 OKF 导出（${pages} 页 / ${claimsTotal} claims）"`,
  `generated: { by: memcore-export, at: ${yaml(now)} }`,
  '---',
  '',
  `# memcore 精品记忆库（${pages} 页）`,
  '',
  `> 导出自 memcore v0.3 core 区。claims sidecar 在 \`.claims/\`，每条事实可溯源。`,
  '',
  ...[...byTopic.entries()].flatMap(([topic, list]) => [
    `## ${topic}（${list.length}）`,
    '',
    ...list.map((x) => `- [${x.title}](./${x.file.replace(/\\/g, '/')})`),
    '',
  ]),
].join('\n');
writeFileSync(join(OUT, 'index.md'), index, 'utf8');

console.log(`OK 已导出 ${pages} 页 OKF wiki（claims sidecar ${claimsTotal} 条）→ ${OUT}`);
console.log(`  试读图谱：npx openwiki visualize "${OUT}" --no-open`);
process.exit(0);
