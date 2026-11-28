import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const AUTOSTART_FILE = 'crowsnest.cmd';

// Single-quoted PowerShell literal. PowerShell treats the ASCII quote and the typographic quotes
// U+2018, U+2019, U+201A and U+201B all as quote characters, so every one of them is doubled.
const psq = (s: string): string => `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, (c) => c + c)}'`;

// Quotes one argument for CommandLineToArgvW (what node parses): wraps in double quotes, backslashes before a
// quote are doubled and the quote is escaped. Windows file names cannot contain `"`, but we stay correct anyway.
export function winArgQuote(s: string): string {
  let out = '"';
  let bs = 0;
  for (const ch of s) {
    if (ch === '\\') { bs++; continue; }
    out += ch === '"' ? '\\'.repeat(bs * 2 + 1) + '"' : '\\'.repeat(bs) + ch;
    bs = 0;
  }
  return `${out}${'\\'.repeat(bs * 2)}"`;
}

// The PowerShell script the Startup entry runs. Start-Process in Windows PowerShell 5.1 joins -ArgumentList
// elements with plain spaces and does no quoting, so the path is quoted for argv ourselves (winArgQuote) and
// then wrapped as a PowerShell literal. `wait` (tests only) keeps the process attached instead of hidden.
export function autostartScript(nodePath: string, mainPath: string, mode: 'hidden' | 'wait' = 'hidden'): string {
  const tail = mode === 'hidden' ? '-WindowStyle Hidden' : '-NoNewWindow -Wait';
  return `Start-Process -FilePath ${psq(nodePath)} -ArgumentList @(${psq(winArgQuote(mainPath))},'--no-open') ${tail}`;
}

// win32: a .cmd in the user's Startup folder (no admin). It contains ONLY ASCII: a fixed powershell.exe command
// line plus the script as base64 UTF-16LE (-EncodedCommand), so cmd.exe never sees path characters (no `&^()|<>%`
// injection, no OEM code page mangling of non-ASCII paths). Other platforms: null (not supported yet).
export function autostartEntry(
  platform: NodeJS.Platform,
  appData: string,
  nodePath: string,
  mainPath: string,
  mode: 'hidden' | 'wait' = 'hidden',
): { file: string; content: string } | null {
  if (platform !== 'win32') return null;
  const file = path.win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', AUTOSTART_FILE);
  const encoded = Buffer.from(autostartScript(nodePath, mainPath, mode), 'utf16le').toString('base64');
  const content = [
    '@echo off',
    `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
    '',
  ].join('\r\n');
  return { file, content };
}

export type AutostartResult = 'enabled' | 'already-enabled' | 'disabled' | 'not-enabled' | 'unsupported';

export function autostartEnable(platform: NodeJS.Platform, appData: string, nodePath: string, mainPath: string): AutostartResult {
  const e = autostartEntry(platform, appData, nodePath, mainPath);
  if (!e) return 'unsupported';
  try { if (readFileSync(e.file, 'utf8') === e.content) return 'already-enabled'; } catch { /* missing: create */ }
  mkdirSync(path.dirname(e.file), { recursive: true });
  writeFileSync(e.file, e.content);
  return 'enabled';
}

// Removes only our own entry file.
export function autostartDisable(platform: NodeJS.Platform, appData: string): AutostartResult {
  const e = autostartEntry(platform, appData, 'node', 'main');
  if (!e) return 'unsupported';
  if (!existsSync(e.file)) return 'not-enabled';
  unlinkSync(e.file);
  return 'disabled';
}

export function autostartStatus(platform: NodeJS.Platform, appData: string): 'enabled' | 'not-enabled' | 'unsupported' {
  const e = autostartEntry(platform, appData, 'node', 'main');
  if (!e) return 'unsupported';
  return existsSync(e.file) ? 'enabled' : 'not-enabled';
}
