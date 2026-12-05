// mutation-test.mjs —— memcore 变异测试（TS 版：注入 src/*.ts → 重编译 → 跑 49 项 runner）
// 方法：逐个把一个变异注入 src/server.ts / src/promote.ts，重编译 dist，跑全量 test-runner.mjs：
//   退出码非 0 = 变异体被杀死（测试有效）；退出码 0 = 变异体存活（测试盲区）
// 结束后恢复原文件并重编译，做基线确认。
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('./', import.meta.url));
const RUNNER = DIR + 'test-runner.mjs';
const TSC = DIR + 'node_modules' + '\\' + 'typescript' + '\\' + 'bin' + '\\' + 'tsc';
const build = () => {
  const r = spawnSync(process.execPath, [TSC], { encoding: 'utf8', cwd: DIR });
  if (r.status !== 0) throw new Error('tsc 失败: ' + (r.stdout || '') + (r.stderr || ''));
};

// 每个变异体：注入文件 / 精确原文 / 变异后 / 说明
const MUTANTS = [
  // ---- src/server.ts ----
  { id: 'M01', file: 'src/server.ts', target: 'A5 纯空格元数据',
    find: "const norm = (s: string | null | undefined): string => (s || '').replace(/\\s+/g, ' ').trim();",
    replace: "const norm = (s: string | null | undefined): string => (s || '');" },
  { id: 'M02', file: 'src/server.ts', target: 'A6 大小写归并',
    find: '.update(norm(s).toLowerCase())',
    replace: '.update(norm(s))' },
  { id: 'M03', file: 'src/server.ts', target: 'A6b 归并计数',
    find: 'occurrence_count = staging_memories.occurrence_count + 1,',
    replace: 'occurrence_count = staging_memories.occurrence_count + 0,' },
  { id: 'M04', file: 'src/server.ts', target: 'A1/A6 merged 标志',
    find: 'const merged = !inserted;',
    replace: 'const merged = inserted;' },
  { id: 'M05', file: 'src/server.ts', target: '(等价变异体) verified 恒真——黑盒不可杀',
    find: 'return { id, merged, verified: back.rows.length === 1 };',
    replace: 'return { id, merged, verified: true };' },
  { id: 'M06', file: 'src/server.ts', target: 'C1 检索泄漏正文',
    find: "SELECT id, summary, topic, occurrence_count FROM staging_memories WHERE status='active' ${scopeClause} AND ${where}",
    replace: "SELECT id, summary, topic, occurrence_count, content FROM staging_memories WHERE status='active' ${scopeClause} AND ${where}" },
  { id: 'M07', file: 'src/server.ts', target: 'C5 命中计次',
    find: 'SET last_hit_at = now(), hit_count = hit_count + 1 WHERE id = $1',
    replace: 'SET last_hit_at = now(), hit_count = hit_count WHERE id = $1' },
  { id: 'M08', file: 'src/server.ts', target: 'C4 scope 过滤',
    find: 'const scopeClause = p.scope ? ',
    replace: 'const scopeClause = false ? ' },
  { id: 'M09', file: 'src/server.ts', target: 'A2-A4 元数据守卫',
    find: 'if (!norm(v)) {',
    replace: 'if (false) {' },
  { id: 'M10', file: 'src/server.ts', target: 'A0 空 content 守卫',
    find: 'if (!norm(p.content)) {',
    replace: 'if (false) {' },
  { id: 'M11', file: 'src/server.ts', target: 'C3 多词 AND 语义',
    find: "const where = clauses.join(' AND ');",
    replace: "const where = clauses.join(' OR ');" },
  // ---- src/promote.ts ----
  { id: 'M12', file: 'src/promote.ts', target: 'E1 出口白名单默认关',
    find: 's.source_desc, actor, !!args.values.inject],',
    replace: 's.source_desc, actor, true],' },
  { id: 'M13', file: 'src/promote.ts', target: 'D1 agent 身份拦截',
    find: "if (!by || /^agent/i.test(by)) {",
    replace: 'if (!by) {' },
  { id: 'M14', file: 'src/promote.ts', target: 'D6 重复升格守卫',
    find: "WHERE id=$1 AND status='active'",
    replace: 'WHERE id=$1' },
  { id: 'M15', file: 'src/promote.ts', target: 'D3 dry-run 不落库',
    find: "if (args.values['dry-run']) {",
    replace: 'if (false) {' },
];

const originals = new Map();
for (const f of ['src/server.ts', 'src/promote.ts']) originals.set(f, readFileSync(DIR + f, 'utf8'));
mkdirSync(DIR + 'mutation-out', { recursive: true });
build();

console.log(`== 基线：未变异全量 runner（TS 构建） ==`);
const base = spawnSync(process.execPath, [RUNNER], { encoding: 'utf8', timeout: 300000 });
const baseOut = (base.stdout || '') + (base.stderr || '');
console.log(`基线退出码=${base.status}（应为 0）`);
if (base.status !== 0) {
  console.log('基线就不绿，终止（先修环境再变异）：');
  console.log(baseOut.split('\n').filter(l => l.includes('FAIL')).join('\n'));
  process.exit(2);
}

let killed = 0, survived = 0;
const results = [];
for (const m of MUTANTS) {
  const src = originals.get(m.file);
  const n = src.split(m.find).length - 1;
  if (n !== 1) { console.log(`SKIP ${m.id}（原文匹配 ${n} 次，需人工核对）`); results.push({ ...m, status: 'skip' }); continue; }
  writeFileSync(DIR + m.file, src.replace(m.find, m.replace));
  let r;
  try { build(); r = spawnSync(process.execPath, [RUNNER], { encoding: 'utf8', timeout: 300000 }); }
  finally { writeFileSync(DIR + m.file, src); build(); } // 立即恢复并重编译
  const out = (r.stdout || '') + (r.stderr || '');
  writeFileSync(DIR + `mutation-out/${m.id}.txt`, out);
  const failLines = out.split('\n').filter(l => l.includes('FAIL')).map(l => l.trim().split(' ').slice(0, 2).join(' ')).slice(0, 4);
  const killedIt = r.status !== 0;
  killedIt ? killed++ : survived++;
  results.push({ ...m, status: killedIt ? 'killed' : 'SURVIVED', killers: failLines });
  console.log(`${killedIt ? 'killed ' : 'SURVIVED'} ${m.id} [${m.file}] ${m.target}${failLines.length ? ' ← ' + failLines.join(', ') : ''}`);
}

// 恢复校验
for (const [f, src] of originals) {
  const now = readFileSync(DIR + f, 'utf8');
  if (now !== src) { writeFileSync(DIR + f, src); console.log(`警告：${f} 恢复不一致，已强制写回`); }
}
build();

console.log(`\n=== 变异分数: ${killed}/${killed + survived}（killed ${killed} / survived ${survived}） ===`);
const surv = results.filter(r => r.status === 'SURVIVED');
if (surv.length) { console.log('存活变异体（= 测试盲区）:'); surv.forEach(r => console.log(`  - ${r.id} ${r.target}`)); }
