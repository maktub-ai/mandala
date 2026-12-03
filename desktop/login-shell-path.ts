import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';

const marker = 'MANDALA_PATH=', valueMarker = 'MANDALA_ENV_';

export async function loginShellPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): Promise<string> {
  return (await loginShellEnvironment(env, home)).path;
}

/**
 * Reads PATH, and optionally a few named variables, as the user's login shell sets them. Desktop
 * apps start without shell startup files, so tools configured there (an installer's PATH entry,
 * a CLI's profile directory or gateway) are otherwise invisible. Unset names are left out.
 */
export function loginShellEnvironment(env: NodeJS.ProcessEnv = process.env, home = homedir(), names: string[] = []): Promise<{ path: string; values: Record<string, string> }> {
  const fallback = { path: env.PATH ?? '', values: {} };
  if (process.platform === 'win32') return Promise.resolve(fallback);
  const shell = env.SHELL && isAbsolute(env.SHELL) ? env.SHELL : '/bin/zsh';
  const wanted = names.filter(name => /^[A-Z_][A-Z0-9_]*$/.test(name));
  const script = ['printf "\\nMANDALA_PATH=%s\\n" "$PATH"',
    ...wanted.map(name => '[ -n "${' + name + '+x}" ] && printf "\\n' + valueMarker + name + '=%s\\n" "$' + name + '"'), 'true'].join('; ');
  return new Promise(resolve => {
    // Shell startup files can be slow, noisy or depend on cwd. Run them from
    // the user's home, never from an Agent's project or probe directory.
    try {
      const child = execFile(shell, ['-ilc', script], {
        cwd: home, env: { ...env, PWD: home }, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      }, (error, stdout) => {
        if (error) return resolve(fallback);
        const lines = stdout.split(/\r?\n/), path = lines.find(line => line.startsWith(marker));
        const values: Record<string, string> = {};
        for (const line of lines) {
          if (!line.startsWith(valueMarker)) continue;
          const [name, ...rest] = line.slice(valueMarker.length).split('=');
          if (wanted.includes(name)) values[name] = rest.join('=');
        }
        resolve({ path: path ? path.slice(marker.length) : fallback.path, values });
      });
      child.stdin?.end();
    } catch {
      // macOS may reject the spawn before execFile can deliver its callback.
      resolve(fallback);
    }
  });
}
