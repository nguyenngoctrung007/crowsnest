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

export interface InputPreview { text: string; mono: boolean; label: string | null; full: string | null }

const PREVIEW_MAX = 300;
const FULL_MAX = 4000;
const PATH_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read']);
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

// What to show for a permission request: Bash -> command, file tools -> path, anything else -> short JSON with a full view.
export function previewToolInput(toolName: string | null, input: unknown): InputPreview {
  const o = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : null;
  if (toolName === 'Bash' && typeof o?.command === 'string') {
    return { text: clip(o.command, FULL_MAX), mono: true, label: 'Lệnh', full: null };
  }
  if (toolName !== null && PATH_TOOLS.has(toolName) && typeof o?.file_path === 'string') {
    return { text: o.file_path, mono: true, label: 'Tệp', full: null };
  }
  let json: string;
  try { json = JSON.stringify(input ?? {}) ?? ''; } catch { json = ''; }
  if (json.length <= PREVIEW_MAX) return { text: json, mono: true, label: null, full: null };
  let pretty: string;
  try { pretty = JSON.stringify(input, null, 2) ?? json; } catch { pretty = json; }
  return { text: clip(json, PREVIEW_MAX), mono: true, label: null, full: clip(pretty, FULL_MAX) };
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
