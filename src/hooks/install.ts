import {
  constants,
  copyFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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
// it contains, case-insensitively, both `crowsnest` and `hooks/hook-client`. Install uses it for idempotency
// (and to replace stale commands), uninstall uses it to remove only our entries.
// Anything else is the user's and is never touched.
export function isOurs(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const c = command.replaceAll('\\', '/').toLowerCase();
  return c.includes('crowsnest') && c.includes('hooks/hook-client');
}

// Control entries (permission / question / turn-end answers from the dashboard) run a different client.
export function isOursControl(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const c = command.replaceAll('\\', '/').toLowerCase();
  return c.includes('crowsnest') && c.includes('hooks/control-client');
}

export const CONTROL_HOOKS: readonly { event: string; matcher: string }[] = [
  { event: 'PermissionRequest', matcher: '' },
  { event: 'PreToolUse', matcher: 'AskUserQuestion' },
  { event: 'Stop', matcher: '' },
];

type Pred = (command: unknown) => boolean;
const either: Pred = (c) => isOurs(c) || isOursControl(c);

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isHookWhere(h: unknown, pred: Pred): boolean {
  return isObject(h) && pred(h.command);
}

function entryWhere(entry: unknown, pred: Pred): boolean {
  return isObject(entry) && Array.isArray(entry.hooks) && entry.hooks.some((h) => isHookWhere(h, pred));
}

const entryIsOurs = (entry: unknown): boolean => entryWhere(entry, isOurs);

// Removes only our commands; a group that also holds user commands keeps them.
function stripOurs(list: unknown[], pred: Pred = isOurs): { kept: unknown[]; removed: number } {
  const kept: unknown[] = [];
  let removed = 0;
  for (const entry of list) {
    if (!entryWhere(entry, pred)) {
      kept.push(entry);
      continue;
    }
    const e = entry as Json;
    const rest = (e.hooks as unknown[]).filter((h) => !isHookWhere(h, pred));
    removed += (e.hooks as unknown[]).length - rest.length;
    if (rest.length > 0) kept.push({ ...e, hooks: rest });
  }
  return { kept, removed };
}

// Returns null when the file does not exist. Throws (changing nothing) on invalid JSON or unexpected shape.
// A leading UTF-8 BOM is tolerated; comments are not (JSON.parse rejects them).
function loadSettings(file: string): Json | null {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8').replace(/^﻿/, '');
  const parsed: unknown = JSON.parse(text);
  if (!isObject(parsed)) throw new Error(`${file}: top-level JSON value is not an object`);
  if (parsed.hooks !== undefined) {
    if (!isObject(parsed.hooks)) throw new Error(`${file}: "hooks" is not an object`);
    for (const [event, list] of Object.entries(parsed.hooks)) {
      if (!Array.isArray(list)) throw new Error(`${file}: hooks.${event} is not an array`);
    }
  }
  return parsed;
}

// Atomic: temp file next to the REAL file (a symlinked settings.json keeps its link), same mode as
// the original, then rename over it. The temp file is removed if anything fails.
function writeAtomic(file: string, obj: Json): void {
  // A missing file is created directly through the temp+rename path (no placeholder left behind on failure).
  const real = existsSync(file) ? realpathSync(file) : file;
  const mode = existsSync(real) ? statSync(real).mode & 0o777 : 0o666;
  const tmp = path.join(path.dirname(real), `${path.basename(real)}.tmp-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode });
    renameSync(tmp, real);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // temp may not exist
    }
    throw err;
  }
}

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Never overwrites an existing backup: on name collision appends -1, -2, ...
function backup(settingsFile: string, now: Date): string {
  const base = `${settingsFile}.crowsnest-backup-${stamp(now)}`;
  for (let i = 0; ; i++) {
    const target = i === 0 ? base : `${base}-${i}`;
    try {
      copyFileSync(settingsFile, target, constants.COPYFILE_EXCL);
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || i > 1000) throw err;
    }
  }
}

export function installHooks(
  settingsFile: string,
  command: string,
  now: () => Date = () => new Date(),
  opts: { controlCommand?: string } = {},
): { backupFile: string | null; added: number } {
  const existing = loadSettings(settingsFile);
  const settings: Json = existing ?? {};
  const hooks: Json = isObject(settings.hooks) ? settings.hooks : {};

  let added = 0;
  for (const event of HOOK_EVENTS) {
    const list = (hooks[event] as unknown[] | undefined) ?? [];
    const ours = list.filter(entryIsOurs);
    // Already exactly our current entry: nothing to do (idempotent).
    if (
      ours.length === 1 &&
      isObject(ours[0]) &&
      (ours[0].hooks as unknown[]).length === 1 &&
      (ours[0].hooks as Json[])[0].command === command
    ) {
      continue;
    }
    const { kept } = stripOurs(list);
    hooks[event] = [...kept, { matcher: '', hooks: [{ type: 'command', command, timeout: 2 }] }];
    added++;
  }
  if (opts.controlCommand !== undefined) {
    const controlCommand = opts.controlCommand;
    for (const { event, matcher } of CONTROL_HOOKS) {
      const list = (hooks[event] as unknown[] | undefined) ?? [];
      const ours = list.filter((e) => entryWhere(e, isOursControl));
      if (
        ours.length === 1 &&
        isObject(ours[0]) &&
        ours[0].matcher === matcher &&
        (ours[0].hooks as unknown[]).length === 1 &&
        (ours[0].hooks as Json[])[0].command === controlCommand &&
        (ours[0].hooks as Json[])[0].timeout === 600
      ) {
        continue;
      }
      const { kept } = stripOurs(list, isOursControl);
      hooks[event] = [...kept, { matcher, hooks: [{ type: 'command', command: controlCommand, timeout: 600 }] }];
      added++;
    }
  }
  if (added === 0) return { backupFile: null, added: 0 };

  const backupFile = existing !== null ? backup(settingsFile, now()) : null;
  settings.hooks = hooks;
  writeAtomic(settingsFile, settings);
  return { backupFile, added };
}

export function uninstallHooks(
  settingsFile: string,
  now: () => Date = () => new Date(),
): { removed: number } {
  const settings = loadSettings(settingsFile);
  if (settings === null || !isObject(settings.hooks)) return { removed: 0 };
  const hooks = settings.hooks;

  let removed = 0;
  for (const [event, list] of Object.entries(hooks)) {
    const res = stripOurs(list as unknown[], either);
    removed += res.removed;
    if (res.kept.length === 0 && (list as unknown[]).length > 0) delete hooks[event];
    else hooks[event] = res.kept;
  }
  if (removed === 0) return { removed: 0 };
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  backup(settingsFile, now());
  writeAtomic(settingsFile, settings);
  return { removed };
}
