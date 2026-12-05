// analyze-session.mjs —— 解析 OpenCode session 导出，看新会话是否调用了 memcore 工具
import { readFileSync } from 'node:fs';
const j = JSON.parse(readFileSync('C:/Users/sunzy/Desktop/session_export.json', 'utf8'));
for (const m of j.messages) {
  const role = m.role ?? m.info?.role;
  const parts = m.parts ?? m.content ?? [];
  let text = '';
  const toolCalls = [];
  if (typeof parts === 'string') text = parts;
  else if (Array.isArray(parts)) {
    for (const p of parts) {
      if (typeof p === 'string') { text += p + ' '; continue; }
      if (p.type === 'text' || p.text) { text += (p.text || '') + ' '; continue; }
      if (p.type === 'tool' || p.tool || p.toolName) {
        toolCalls.push(JSON.stringify(p).slice(0, 300));
      }
    }
  }
  console.log('===', role, '===');
  if (text.trim()) console.log(text.slice(0, 1000));
  if (toolCalls.length) console.log('[TOOLS]', toolCalls.join('\n'));
  console.log();
}
