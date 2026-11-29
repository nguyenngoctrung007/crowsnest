// Pure helpers for the control UI (no DOM, no preact): answer composing, tool-input preview, countdown, error copy.
import type { QuestionView } from './api.ts';

export interface Answer { picked: string[]; other: string }

// One line per question: "<header or question>: <choice>[, <choice>]". Unanswered questions are skipped.
export function composeAnswer(questions: QuestionView[], answers: Answer[]): string {
  const lines: string[] = [];
  questions.forEach((q, i) => {
    const a = answers[i];
    if (!a) return;
    const parts = [...a.picked];
    const other = a.other.trim();
    if (other) parts.push(other);
    if (parts.length === 0) return;
    lines.push(`${q.header?.trim() || q.question}: ${parts.join(', ')}`);
  });
  return lines.join('\n');
}

export const isAnswered = (a: Answer | undefined): boolean => !!a && (a.picked.length > 0 || a.other.trim() !== '');
export const allAnswered = (questions: QuestionView[], answers: Answer[]): boolean =>
  questions.length > 0 && questions.every((_, i) => isAnswered(answers[i]));

export interface PreviewBlock { label: string; text: string }
// text: the main line, shown in full (never cut silently); long: it deserves the "Xem đầy đủ" toggle;
// full: an expanded alternative (generic JSON); blocks: what a file tool writes; hidden: the input holds
// invisible / bidi / control characters somewhere, so what you see may not be what runs.
export interface InputPreview {
  text: string; mono: boolean; label: string | null; full: string | null; long: boolean; blocks: PreviewBlock[]; hidden: boolean;
}

const PREVIEW_MAX = 300;
const LONG_LINES = 6;
const PATH_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read']);
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);
const pretty = (v: unknown): string => {
  try { return JSON.stringify(v ?? {}, null, 2) ?? ''; } catch { return ''; }
};
const isLong = (s: string): boolean => s.length > PREVIEW_MAX || s.split('\n').length > LONG_LINES;

// Zero-width, bidi embedding/override/isolate, BOM, and C0 controls other than \t \n (a \r is fine only in \r\n).
// eslint-disable-next-line no-control-regex
const HIDDEN = /[​-‏‪-‮⁦-⁩﻿\u0000-\u0008\u000B\u000C\u000E-\u001F]|\r(?!\n)/;
export function hasHiddenChars(v: unknown, depth = 0): boolean {
  if (typeof v === 'string') return HIDDEN.test(v);
  if (depth > 64 || typeof v !== 'object' || v === null) return false;
  if (Array.isArray(v)) return v.some((x) => hasHiddenChars(x, depth + 1));
  return Object.entries(v).some(([k, x]) => HIDDEN.test(k) || hasHiddenChars(x, depth + 1));
}

// The content a file tool would write, or one block with the whole input when it is not in the expected shape.
function fileBlocks(toolName: string, o: Record<string, unknown>): PreviewBlock[] {
  const whole = (): PreviewBlock[] => [{ label: 'Dữ liệu gửi kèm', text: pretty(o) }];
  const str = (v: unknown): v is string => typeof v === 'string';
  switch (toolName) {
    case 'Write':
      return str(o.content) ? [{ label: 'Nội dung ghi', text: o.content }] : whole();
    case 'Edit':
      return str(o.old_string) && str(o.new_string)
        ? [{ label: o.replace_all === true ? 'Thay đoạn (mọi chỗ)' : 'Thay đoạn', text: o.old_string }, { label: 'Bằng', text: o.new_string }]
        : whole();
    case 'MultiEdit': {
      const edits = o.edits;
      if (!Array.isArray(edits) || edits.length === 0) return whole();
      const out: PreviewBlock[] = [];
      for (const [i, e] of edits.entries()) {
        const r = typeof e === 'object' && e !== null ? (e as Record<string, unknown>) : null;
        if (!r || !str(r.old_string) || !str(r.new_string)) return whole();
        const n = `${i + 1}/${edits.length}`;
        out.push({ label: `Sửa ${n}: thay đoạn${r.replace_all === true ? ' (mọi chỗ)' : ''}`, text: r.old_string },
          { label: `Sửa ${n}: bằng`, text: r.new_string });
      }
      return out;
    }
    case 'NotebookEdit':
      if (o.edit_mode === 'delete') return [{ label: 'Xoá ô', text: str(o.cell_id) ? o.cell_id : pretty(o) }];
      return str(o.new_source) ? [{ label: 'Nội dung ô', text: o.new_source }] : whole();
    default:
      return [];
  }
}

// What to show for a permission request: Bash -> the whole command, file tools -> path plus what they write,
// anything else -> short JSON with a full view.
export function previewToolInput(toolName: string | null, input: unknown): InputPreview {
  const o = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  const hidden = hasHiddenChars(input);
  if (toolName === 'Bash' && typeof o?.command === 'string') {
    return { text: o.command, mono: true, label: 'Lệnh', full: null, long: isLong(o.command), blocks: [], hidden };
  }
  const filePath = o && (typeof o.file_path === 'string' ? o.file_path : typeof o.notebook_path === 'string' ? o.notebook_path : null);
  if (toolName !== null && PATH_TOOLS.has(toolName) && o && filePath !== null) {
    return { text: filePath, mono: true, label: 'Tệp', full: null, long: false, blocks: fileBlocks(toolName, o), hidden };
  }
  let json: string;
  try { json = JSON.stringify(input ?? {}) ?? ''; } catch { json = ''; }
  if (json.length <= PREVIEW_MAX) return { text: json, mono: true, label: null, full: null, long: false, blocks: [], hidden };
  return { text: clip(json, PREVIEW_MAX), mono: true, label: null, full: pretty(input) || json, long: true, blocks: [], hidden };
}

// "m:ss" until expiry, or null once it has passed.
export function formatCountdown(expiresAt: number, now: number): string | null {
  const ms = expiresAt - now;
  if (ms <= 0) return null;
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const clockLabel = (ts: number): string =>
  new Date(ts).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false });

// Server error strings (see the HTTP contract) -> short Vietnamese copy.
export function controlErrorText(error: string): string {
  switch (error) {
    case 'not found': return 'Yêu cầu đã hết hạn hoặc đã được xử lý';
    case 'bad request': return 'Yêu cầu không hợp lệ';
    case 'too many requests': return 'Thao tác quá nhanh, thử lại sau';
    case 'not running': return 'Session không còn chạy';
    case 'not ended': return 'Session chưa kết thúc';
    case 'folder missing': return 'Thư mục không còn tồn tại';
    case 'app not found': return 'Không tìm thấy chương trình';
    case 'not supported': return 'Chưa hỗ trợ trên hệ điều hành này';
    case 'failed': return 'Không thực hiện được';
    case 'network': return 'Mất kết nối tới server';
    default: return 'Có lỗi xảy ra';
  }
}
