// Secret redaction for text that is stored or shown (snippets). Pure, no imports.

const REDACTED = '[REDACTED]';

// Full PEM private key blocks (multi-line).
const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END ([A-Z0-9 ]+ )?PRIVATE KEY-----/g;

// Well-known provider key shapes.
const PROVIDER_KEYS: RegExp[] = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g,                       // Anthropic / OpenAI style
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{36,}/g,                  // GitHub tokens
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}/g,                // GitHub fine-grained PAT
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![0-9A-Z])/g,                // AWS access key id
  /(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}/g,               // Slack tokens
  /eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+/g, // JWT
];

const KEY_NAMES =
  'password|passwd|pwd|secret|token|api[-_]?key|access[-_]?key|auth|authorization|bearer|private[-_]?key|client[-_]?secret';

// `key: value`, `key=value` (optionally with a `Bearer ` prefix on the value).
const KEY_VALUE = new RegExp(
  `(?<![A-Za-z])(${KEY_NAMES})(?![A-Za-z])(\\s*[:=]\\s*)(?:bearer\\s+)?[^\\s"'&,;]+`,
  'gi',
);
// CLI flags taking the value as the next word, e.g. `--api-key abc`.
const KEY_FLAG = new RegExp(`(--(?:${KEY_NAMES})(?![A-Za-z]))(\\s+)[^\\s"']+`, 'gi');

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

// Replaces secrets in `text` with [REDACTED]; surrounding text is kept.
export function redact(text: string): string {
  let out = text.replace(PEM_BLOCK, REDACTED);
  for (const re of PROVIDER_KEYS) out = out.replace(re, REDACTED);
  out = out.replace(KEY_VALUE, `$1$2${REDACTED}`);
  out = out.replace(KEY_FLAG, `$1$2${REDACTED}`);
  out = out.replace(CANDIDATE, (tok) => (looksSecret(tok) ? REDACTED : tok));
  return out;
}

// Single-line, redacted, truncated preview of `text` (at most `max` chars, ending with an ellipsis when cut).
// Redaction runs before truncation so a secret straddling the cut cannot leak.
export function snippet(text: string | null | undefined, max = 150): string | null {
  if (text == null) return null;
  const flat = redact(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, max - 1).trimEnd() + '…';
}
