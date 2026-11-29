// Secret redaction for text that is stored or shown (snippets). Pure, no imports.

const REDACTED = '[REDACTED]';

// PEM private key: BEGIN header through END footer, or to end of text when the footer is missing
// (lazy scan with an end-of-text alternative keeps this linear).
const PEM_BLOCK =
  /-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END ([A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g;

// Well-known provider key shapes.
const PROVIDER_KEYS: RegExp[] = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g,                       // Anthropic / OpenAI style
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{36,}/g,                  // GitHub tokens
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}/g,                // GitHub fine-grained PAT
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![0-9A-Z])/g,                // AWS access key id
  /(?<![A-Za-z0-9])ASIA[0-9A-Z]{16}(?![0-9A-Z])/g,                // AWS temporary key id
  /(?<![A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g,        // Stripe
  /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{35}/g,                       // Google API key
  /(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}/g,               // Slack tokens
  /eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+/g, // JWT
];

// scheme://user:password@host -> keep everything but the password.
const URL_CREDS = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(@)/g;

// A key name followed by its separator. Value parsing is done in code (see redactPairs) so that
// a non-sensitive key never swallows a sensitive pair after it.
const KEY_SEP = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)(["']?)(\s*[:=]\s*)/g;
// CLI flag whose value is the next word.
const FLAG_SEP = /(?<![A-Za-z0-9_-])(--[A-Za-z0-9_-]+)(\s+)(?!-)/g;

const SENSITIVE_SUBSTRING = /password|passwd|pwd|secret|token|apikey|accesskey|privatekey|bearer/;

function keySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[-_.\s]+/);
}

function isSensitiveKey(key: string): boolean {
  if (SENSITIVE_SUBSTRING.test(key.toLowerCase().replace(/[-_.]/g, ''))) return true;
  const segs = keySegments(key);
  return segs.includes('auth') || segs.includes('authorization');
}

const QUOTED_DQ = /"(?:[^"\\]|\\[\s\S]?)*(?:"|$)/y;
const QUOTED_SQ = /'(?:[^'\\]|\\[\s\S]?)*(?:'|$)/y;
const UNQUOTED = /(?:bearer\s+)?[^\s"']+/iy;
const UNQUOTED_URL = /(?:bearer\s+)?[^\s"'&]+/iy;
const TO_EOL = /[^\r\n]*/y;

function matchAt(re: RegExp, text: string, pos: number): number {
  re.lastIndex = pos;
  const m = re.exec(text);
  return m ? pos + m[0].length : -1;
}

// End index of the value starting at `pos`, or -1 when there is no value.
function valueEnd(text: string, pos: number, key: string, urlContext: boolean): number {
  const c = text[pos];
  if (c === '"') return matchAt(QUOTED_DQ, text, pos);
  if (c === "'") return matchAt(QUOTED_SQ, text, pos);
  if (keySegments(key).includes('authorization')) return matchAt(TO_EOL, text, pos);
  return matchAt(urlContext ? UNQUOTED_URL : UNQUOTED, text, pos);
}

function redactPairs(text: string, sep: RegExp, isFlag: boolean): string {
  let out = '';
  let last = 0;
  sep.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = sep.exec(text)) !== null) {
    const key = m[1] as string;
    if (!isSensitiveKey(key)) continue;
    const start = m.index + m[0].length;
    const prev = m.index > 0 ? text[m.index - 1] : '';
    const end = valueEnd(text, start, key, !isFlag && (prev === '?' || prev === '&'));
    if (end <= start) continue;
    out += text.slice(last, start) + REDACTED;
    last = end;
    sep.lastIndex = end;
  }
  return out + text.slice(last);
}

// Generic high-entropy tokens (checked by entropy below).
const CANDIDATE = /[A-Za-z0-9+/=_-]{32,}/g;
const HEX_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIN_ENTROPY_BITS = 4.0;

function shannonBits(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function looksSecret(token: string): boolean {
  if (token.length < 32) return false;
  if (HEX_SHA.test(token) || UUID.test(token)) return false;
  return shannonBits(token) >= MIN_ENTROPY_BITS;
}

// A candidate containing path separators is judged per segment, so a long file path is not one "token".
function redactCandidate(tok: string): string {
  if (!/[\/]/.test(tok)) return looksSecret(tok) ? REDACTED : tok;
  // Bare secrets can contain a few '/' (an AWS secret key is 40 base64 chars incl. '/'): judge those whole.
  // Only something with 3+ separators is treated as a path and judged per segment.
  if ((tok.match(/[\/]/g) ?? []).length < 3 && looksSecret(tok)) return REDACTED;
  return tok.split(/([\/])/).map((seg, i) => (i % 2 === 0 && looksSecret(seg) ? REDACTED : seg)).join('');
}

// Replaces secrets in `text` with [REDACTED]; surrounding text is kept.
export function redact(text: string): string {
  let out = text.replace(PEM_BLOCK, REDACTED);
  for (const re of PROVIDER_KEYS) out = out.replace(re, REDACTED);
  out = out.replace(URL_CREDS, `$1${REDACTED}$2`);
  out = redactPairs(out, KEY_SEP, false);
  out = redactPairs(out, FLAG_SEP, true);
  out = out.replace(CANDIDATE, redactCandidate);
  return out;
}

const MAX_SNIPPET_INPUT = 64 * 1024;

// Single-line, redacted, truncated preview of `text` (at most `max` chars, ending with an ellipsis when cut).
// Input is bounded first (dropping a trailing partial word so a cut secret leaves no prefix), then redacted,
// then collapsed and truncated, so a secret straddling the final cut cannot leak.
export function snippet(text: string | null | undefined, max = 150): string | null {
  if (text == null) return null;
  let input = text;
  if (input.length > MAX_SNIPPET_INPUT) {
    input = input.slice(0, MAX_SNIPPET_INPUT);
    const ws = input.search(/\s\S*$/);
    if (ws > 0) input = input.slice(0, ws);
  }
  const flat = redact(input).replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  let cut = flat.slice(0, max - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut.trimEnd() + '…';
}
