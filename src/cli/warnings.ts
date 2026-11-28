type Listener = (w: Error) => void;

// Drops only node:sqlite's ExperimentalWarning from the default warning output.
// Replaces the 'warning' listeners; other warnings are delegated to the original listeners, or
// printed as `(node) <name>: <message>` when there were none. process.emitWarning is not patched.
export function installWarningFilter(proc: NodeJS.Process = process): void {
  const original = proc.listeners('warning') as Listener[];
  proc.removeAllListeners('warning');
  proc.on('warning', (w: Error) => {
    if (w.name === 'ExperimentalWarning' && /sqlite/i.test(w.message)) return;
    if (original.length > 0) { for (const l of original) l.call(proc, w); return; }
    process.stderr.write(`(node) ${w.name}: ${w.message}\n`);
  });
}
