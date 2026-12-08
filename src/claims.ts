// claims.ts —— Grounded Claims 证据解析与校验（v0.3，吸收 OpenWiki 机制）
// 三档证据指针：
//   repo://<绝对路径>#Lx-Ly  —— 读文件行区间重算 hash（区间省略则整文件）
//   memcore://evidence/<id> —— 读库内 evidence.content 重算 hash（content 空则 hash source_url）
//   ov://<OpenViking uri>   —— 无版本通道：仅存建立时快照 hash，校验跳过（诚实标注局限）
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export interface EvidenceState {
  uri: string;
  kind: 'repo' | 'memcore' | 'ov' | 'unknown';
  current_hash: string | null; // 当前证据内容 hash；证据消失时为 null
  skipped: boolean;            // true = 无版本通道，校验跳过
  reason: string | null;
}

export const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

export function parseEvidenceUri(uri: string): { kind: EvidenceState['kind']; path: string; from?: number; to?: number; id?: number } {
  if (uri.startsWith('repo://')) {
    const rest = uri.slice('repo://'.length);
    const m = rest.match(/^(.+?)#L(\d+)-L(\d+)$/);
    if (m) return { kind: 'repo', path: m[1], from: parseInt(m[2], 10), to: parseInt(m[3], 10) };
    return { kind: 'repo', path: rest };
  }
  if (uri.startsWith('memcore://evidence/')) {
    const id = parseInt(uri.slice('memcore://evidence/'.length), 10);
    return { kind: 'memcore', path: uri, id: Number.isNaN(id) ? undefined : id };
  }
  if (uri.startsWith('ov://')) return { kind: 'ov', path: uri };
  return { kind: 'unknown', path: uri };
}

function repoHash(path: string, from?: number, to?: number): string {
  const text = readFileSync(path, 'utf8');
  if (from === undefined) return sha256(text);
  const lines = text.split(/\r?\n/);
  const slice = lines.slice((from || 1) - 1, to || from || 1).join('\n');
  return sha256(slice);
}

type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[] }>;

export async function evidenceState(uri: string, q: Q): Promise<EvidenceState> {
  const p = parseEvidenceUri(uri);
  if (p.kind === 'repo') {
    try {
      return { uri, kind: 'repo', current_hash: repoHash(p.path, p.from, p.to), skipped: false, reason: null };
    } catch {
      return { uri, kind: 'repo', current_hash: null, skipped: false, reason: `证据文件不可读: ${p.path}` };
    }
  }
  if (p.kind === 'memcore') {
    if (!p.id) return { uri, kind: 'memcore', current_hash: null, skipped: false, reason: 'memcore://evidence/ 后缺 id' };
    const r = await q('SELECT content, source_url FROM evidence WHERE id=$1', [p.id]);
    if (!r.rows.length) return { uri, kind: 'memcore', current_hash: null, skipped: false, reason: `evidence #${p.id} 不存在` };
    const row = r.rows[0];
    return { uri, kind: 'memcore', current_hash: sha256(row.content ?? row.source_url ?? ''), skipped: false, reason: null };
  }
  if (p.kind === 'ov') {
    return { uri, kind: 'ov', current_hash: null, skipped: true, reason: 'ov:// 无版本通道，校验跳过（仅存建立时快照 hash）' };
  }
  return { uri, kind: 'unknown', current_hash: null, skipped: true, reason: `未知证据协议: ${uri.split('://')[0]}://` };
}

export type ClaimVerdict = 'match' | 'stale' | 'skipped';

export function verdictOf(state: EvidenceState, claimHash: string | null, prevStatus?: string): { verdict: ClaimVerdict; nextStatus: string | null } {
  if (state.skipped) return { verdict: 'skipped', nextStatus: null };
  if (state.current_hash === null) return { verdict: 'stale', nextStatus: 'stale' };
  if (claimHash && state.current_hash === claimHash) {
    // 曾被判 stale 而后又对上：说明证据被改回原样 → confirmed；一直对上则维持原状态
    if (prevStatus === 'stale') return { verdict: 'match', nextStatus: 'confirmed' };
    return { verdict: 'match', nextStatus: null };
  }
  return { verdict: 'stale', nextStatus: 'stale' };
}
