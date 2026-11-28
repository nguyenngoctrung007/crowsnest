import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const AUTOSTART_FILE = 'crowsnest.cmd';

// Single-quoted PowerShell literal: only the single quote needs doubling.
const psq = (s: string): string => s.replaceAll("'", "''");

// win32: a .cmd in the user's Startup folder that launches node hidden through PowerShell (no admin, no console window).
// Paths are fully quoted (spaces); `%` is doubled so cmd does not expand it. Other platforms: null (not supported yet).
export function autostartEntry(
  platform: NodeJS.Platform,
  appData: string,
  nodePath: string,
  mainPath: string,
): { file: string; content: string } | null {
  if (platform !== 'win32') return null;
  const file = path.win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', AUTOSTART_FILE);
  const args = `\\"${psq(mainPath)}\\" --no-open`;
  const ps = `Start-Process -WindowStyle Hidden -FilePath '${psq(nodePath)}' -ArgumentList '${args}'`;
  const content = ['@echo off', `powershell -NoProfile -WindowStyle Hidden -Command "${ps.replaceAll('%', '%%')}"`, ''].join('\r\n');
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
