type Listener = (w: Error) => void;

// Drops only node:sqlite's ExperimentalWarning from Node's default warning output.
// - Does nothing when the user suppressed warnings (--no-warnings, NODE_NO_WARNINGS=1, process.noProcessWarnings)
//   or when there is no default listener to wrap: nothing is printed or formatted by us.
// - Otherwise wraps the existing 'warning' listeners, so everything else keeps Node's own format (PID prefix etc).
// process.emitWarning is not patched.
export function installWarningFilter(proc: NodeJS.Process = process): void {
  const flagged = (proc as unknown as { noProcessWarnings?: boolean }).noProcessWarnings === true;
  if (flagged || proc.execArgv?.includes('--no-warnings') || proc.env?.NODE_NO_WARNINGS === '1') return;
  const original = proc.listeners('warning') as Listener[];
  if (original.length === 0) return;
  proc.removeAllListeners('warning');
  proc.on('warning', (w: Error) => {
    if (w.name === 'ExperimentalWarning' && /sqlite/i.test(w.message)) return;
    for (const l of original) l.call(proc, w);
  });
}
