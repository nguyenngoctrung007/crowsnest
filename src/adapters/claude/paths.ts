import { homedir as osHomedir, tmpdir as osTmpdir } from 'node:os';
import path from 'node:path';

export interface ClaudePaths { home: string; sessionsDir: string; projectsDir: string; tempRoot: string; settingsFile: string }

// Locations of Claude Code's own files. CLAUDE_CONFIG_DIR overrides ~/.claude.
export function claudePaths(
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = osHomedir(),
  tmpdir: string = osTmpdir(),
): ClaudePaths {
  const home = env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : path.join(homedir, '.claude');
  return {
    home,
    sessionsDir: path.join(home, 'sessions'),
    projectsDir: path.join(home, 'projects'),
    tempRoot: path.join(tmpdir, 'claude'),
    settingsFile: path.join(home, 'settings.json'),
  };
}
