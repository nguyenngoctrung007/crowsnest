import { homedir } from 'node:os';
import path from 'node:path';

// Resolves Crow's Nest's own data directory. CROWSNEST_DATA_DIR wins; otherwise
// %LOCALAPPDATA%\crowsnest on Windows, $XDG_DATA_HOME/crowsnest or ~/.local/share/crowsnest elsewhere.
// env, platform and home are injectable so every platform can be tested on any OS.
export function dataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const override = env.CROWSNEST_DATA_DIR;
  if (override) return override;
  if (platform === 'win32') {
    return path.win32.join(env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local'), 'crowsnest');
  }
  const xdg = env.XDG_DATA_HOME;
  return path.posix.join(xdg ? xdg : path.posix.join(home, '.local', 'share'), 'crowsnest');
}
