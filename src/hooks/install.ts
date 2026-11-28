import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export const HOOK_EVENTS: readonly string[] = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Notification',
  'Stop',
  'SubagentStop',
];

type Json = Record<string, unknown>;

// Ownership marker: a hook command is ours iff, after normalizing backslashes to '/',
// it contains both `crowsnest` and `hooks/hook-client`. Install uses it for idempotency,
// uninstall uses it to remove only our entries. Anything else is the user's and is never touched.
function isOurs(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const c = command.replaceAll('\\', '/');
  return c.includes('crowsnest') && c.includes('hooks/hook-client');
}

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function entryIsOurs(entry: unknown): boolean {
  return isObject(entry) && Array.isArray(entry.hooks) && entry.hooks.some((h) => isObject(h) && isOurs(h.command));
}

// Returns null when the file does not exist. Throws (changing nothing) on invalid JSON or unexpected shape.
function loadSettings(file: string): Json | null {
  if (!existsSync(file)) return null;
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isObject(parsed)) throw new Error(`${file}: top-level JSON value is not an object`);
  if (parsed.hooks !== undefined) {
    if (!isObject(parsed.hooks)) throw new Error(`${file}: "hooks" is not an object`);
    for (const [event, list] of Object.entries(parsed.hooks)) {
      if (!Array.isArray(list)) throw new Error(`${file}: hooks.${event} is not an array`);
    }
  }
  return parsed;
}

// Atomic: temp file in the same directory, then rename over the target.
function writeAtomic(file: string, obj: Json): void {
  const tmp = path.join(path.dirname(file), `${path.basename(file)}.tmp-${randomBytes(6).toString('hex')}`);
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  renameSync(tmp, file);
}

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function installHooks(
  settingsFile: string,
  command: string,
  now: () => Date = () => new Date(),
): { backupFile: string | null; added: number } {
  const existing = loadSettings(settingsFile);
  const settings: Json = existing ?? {};
  const hooks: Json = isObject(settings.hooks) ? settings.hooks : {};

  let added = 0;
  for (const event of HOOK_EVENTS) {
    const list = (hooks[event] as unknown[] | undefined) ?? [];
    if (list.some(entryIsOurs)) continue;
    hooks[event] = [...list, { matcher: '', hooks: [{ type: 'command', command, timeout: 2 }] }];
    added++;
  }
  if (added === 0) return { backupFile: null, added: 0 };

  let backupFile: string | null = null;
  if (existing !== null) {
    backupFile = `${settingsFile}.crowsnest-backup-${stamp(now())}`;
    copyFileSync(settingsFile, backupFile);
  }
  settings.hooks = hooks;
  writeAtomic(settingsFile, settings);
  return { backupFile, added };
}

export function uninstallHooks(settingsFile: string): { removed: number } {
  const settings = loadSettings(settingsFile);
  if (settings === null || !isObject(settings.hooks)) return { removed: 0 };
  const hooks = settings.hooks;

  let removed = 0;
  for (const [event, list] of Object.entries(hooks)) {
    // Strip only our commands; a group that also holds user commands keeps them.
    const kept: unknown[] = [];
    for (const entry of list as unknown[]) {
      if (!entryIsOurs(entry)) {
        kept.push(entry);
        continue;
      }
      const e = entry as Json;
      const rest = (e.hooks as unknown[]).filter((h) => !(isObject(h) && isOurs(h.command)));
      removed += (e.hooks as unknown[]).length - rest.length;
      if (rest.length > 0) kept.push({ ...e, hooks: rest });
    }
    if (kept.length === 0 && (list as unknown[]).length > 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (removed === 0) return { removed: 0 };
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  writeAtomic(settingsFile, settings);
  return { removed };
}
