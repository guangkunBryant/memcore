// draft2direct.mjs —— memcore-curate 草稿 → promote.js --direct 命令清单
// 用法：node draft2direct.mjs <draft.json> [--out <命令输出目录>] [--by <人名>]
// 只生成命令与内容文件，不代跑（守则：direct 必须由人本人执行，--by 拒绝 agent 身份）。
// synthetic=true 的草稿（虚构/演示数据）硬拦截，禁止生成可发布命令。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';

const [draftPath, ...rest] = process.argv.slice(2);
if (!draftPath) {
  console.error('用法：node draft2direct.mjs <draft.json> [--out <目录>] [--by <人名>]');
  console.error('  生成 promote.js --direct 命令清单与正文内容文件；命令由人本人复制执行，本脚本不代跑。');
  process.exit(1);
}
const get = (flag) => {
  const i = rest.indexOf(flag);
  return i >= 0 ? rest[i + 1] : undefined;
};
const by = get('--by') ?? '<你的名字>';
const outDir = get('--out') ?? dirname(resolve(draftPath));
mkdirSync(outDir, { recursive: true });

let draft;
try {
  draft = JSON.parse(readFileSync(draftPath, 'utf8'));
} catch (e) {
  console.error(`拒绝：草稿 JSON 解析失败 —— ${e.message}`);
  process.exit(1);
}
if (draft.version !== 1) {
  console.error(`拒绝：只支持 v1 草稿契约，收到 version=${draft.version}`);
  process.exit(1);
}
if (draft.synthetic === true) {
  console.error('拦截：synthetic=true（虚构/演示数据）——禁止生成可发布命令，请勿入库。');
  process.exit(1);
}

const cardFile = (i) => join(outDir, `${basename(draftPath, '.json')}.card${i + 1}.md`);
const commands = [];

(draft.cards ?? []).forEach((c, i) => {
  const title = c.title.trim();
  const topic = (c.kind === 'memory' && c.subject ? c.subject : c.kind).trim();
  const scope = (c.scopeHint ?? 'general').trim() || 'general';
  const lines = [];
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(c.summary?.text ?? '');
  if (c.when) { lines.push(''); lines.push(`## 何时想起\n\n${c.when}`); }
  if (c.kind === 'experience') {
    if (c.steps?.length) { lines.push(''); lines.push('## 步骤\n'); c.steps.forEach((s, j) => lines.push(`${j + 1}. ${s.text ?? s}`)); }
    if (c.check) { lines.push(''); lines.push(`## 验证\n\n${c.check}`); }
    if (c.outcome) { lines.push(''); lines.push(`## 结果\n\n${c.outcome.text ?? c.outcome}`); }
  }
  if (c.kind === 'memory') {
    if (c.validFrom) lines.push(`\n生效：${c.validFrom}`);
    if (c.reviewOn) lines.push(`复核：${c.reviewOn}`);
  }
  if (c.avoid) { lines.push(''); lines.push(`## 禁用条件\n\n${c.avoid}`); }
  const lim = c.limitations?.map((l) => l.text ?? l).join('；');
  if (lim) { lines.push(''); lines.push(`## 局限\n\n${lim}`); }
  const refs = c.summary?.refs?.length ? `\n\n（证据 refs：${c.summary.refs.join(', ')}；出处见草稿 sources 段）` : '';
  lines.push(refs);

  const f = cardFile(i);
  writeFileSync(f, lines.join('\n'), 'utf8');
  const scopeArg = scope && scope !== 'general' ? ` --scope "${scope.replace(/"/g, '')}"` : '';
  commands.push(
    `node dist/promote.js --direct --file "${resolve(f)}" --summary "${title.replace(/"/g, '')}" --topic "${topic.replace(/"/g, '')}"${scopeArg} --by ${by}`,
  );
});

console.log(`草稿：${draft.taskRef}（coverage=${draft.coverage}，cards=${(draft.cards ?? []).length}）`);
if (draft.missing?.length) console.log(`缺口（coverage=partial）：${draft.missing.join('；')}`);
console.log('');
if (!commands.length) {
  console.log('草稿零卡（withheld）——没有可入库条目，无需执行命令。');
  if (draft.withheld?.length) console.log(`未收录理由：${(Array.isArray(draft.withheld) ? draft.withheld : []).map((w) => w.reason ?? w).join('；')}`);
  process.exit(0);
}
console.log('生成的 direct 命令清单（由你本人复制执行；agent 不能代跑）：');
commands.forEach((cmd, i) => console.log(`\n[${i + 1}]\n  ${cmd}`));
console.log('\n执行成功会输出「OK 已直传为精品记忆 #<id>」——该 id 即入库凭据。');
console.log('注意：第一条可加 --inject 预览开关，但默认建议不开（inject=false 先观察，需要注入再 --inject-core <id>）。');
console.log(`正文内容文件已写入：${outDir}`);
