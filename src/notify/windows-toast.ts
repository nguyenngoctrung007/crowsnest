import { spawn } from 'node:child_process';
import type { Notice } from './notifier.ts';

// Borrow PowerShell's own AppUserModelID: unregistered ids make Windows drop toasts silently.
export const TOAST_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

const MAX_IN_FLIGHT = 2;

// Absolute path: a bare 'powershell.exe' would also be looked up in the current directory first on Windows.
export function powershellPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot && /^[A-Za-z]:\\[^"<>|?*]*$/.test(env.SystemRoot) ? env.SystemRoot : 'C:\\Windows';
  return `${root.replace(/\\+$/, '')}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

// Clicking a toast opens its launch URL, so it must stay on the local dashboard.
export function isSafeLaunchUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && /^\d+$/.test(u.port) && !u.username && !u.password;
  } catch {
    return false;
  }
}

// Notice text travels only through this JSON on stdin, never on the command line.
export function toastPayload(n: Notice, baseUrl: string | null): string {
  let launch: string | null = null;
  if (n.sessionId !== null && baseUrl !== null) {
    const base = baseUrl.replace(/\/+$/, '');
    if (isSafeLaunchUrl(base + '/')) launch = `${base}/#/session/${encodeURIComponent(n.sessionId)}`;
  }
  return JSON.stringify({ title: n.title, body: n.body, launch });
}

// Fixed script, no parameters: the only variable input is the stdin JSON, XML-escaped before entering the toast XML.
export function toastScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '[Console]::InputEncoding = [Text.Encoding]::UTF8',
    '$p = [Console]::In.ReadToEnd() | ConvertFrom-Json',
    '$e = { param($s) [System.Security.SecurityElement]::Escape([string]$s) }',
    "$attr = ''",
    `if ($p.launch) { $attr = ' activationType="protocol" launch="' + (& $e $p.launch) + '"' }`,
    `$xml = '<toast' + $attr + '><visual><binding template="ToastGeneric"><text>' + (& $e $p.title) + '</text><text>' + (& $e $p.body) + '</text></binding></visual></toast>'`,
    '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '$doc.LoadXml($xml)',
    '$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)',
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${TOAST_APP_ID}').Show($toast)`,
  ].join('\n');
}

export interface ToastSender { send(n: Notice): void }

export function createWindowsToastSender(o: {
  baseUrl: () => string | null;
  spawnFn?: typeof spawn;
  timeoutMs?: number;
}): ToastSender {
  const spawnFn = o.spawnFn ?? spawn;
  const timeoutMs = o.timeoutMs ?? 10_000;
  const encoded = Buffer.from(toastScript(), 'utf16le').toString('base64');
  const exe = powershellPath();
  let inFlight = 0;

  return {
    send(n) {
      if (inFlight >= MAX_IN_FLIGHT) return;
      inFlight++;
      let released = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const release = (): void => {
        if (released) return;
        released = true;
        if (timer) clearTimeout(timer);
        inFlight--;
      };
      try {
        const child = spawnFn(
          exe,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
          { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] },
        );
        child.on('error', release);
        child.on('exit', release);
        child.stdin?.on('error', () => {});
        timer = setTimeout(() => {
          try { child.kill(); } catch { /* already gone */ }
          release();
        }, timeoutMs);
        timer.unref();
        child.stdin?.write(toastPayload(n, o.baseUrl()));
        child.stdin?.end();
      } catch {
        release();
      }
    },
  };
}
