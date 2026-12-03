import {runtimeCatalog} from '../shared/runtimes';
import type {Cli,CliStatus} from '../shared/types';
import { windowsSystemBinary } from '../cli/windows-system.mjs';
import { productEnv } from '../cli/product-env.mjs';
import { loginShellEnvironment } from '../desktop/login-shell-path';
import { accessSync, constants, lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve, win32 } from 'node:path';
import crossSpawn from 'cross-spawn';
import { fileURLToPath } from 'node:url';
import { execFileSync, type SpawnOptionsWithoutStdio, type ChildProcessWithoutNullStreams } from 'node:child_process';
export type NativeCliDetection = {state:'missing'|'broken'|'blocked'} | {state:'executable';path:string};
export function diagnoseNativeCli(command: string, env: NodeJS.ProcessEnv = process.env): NativeCliDetection {
  const windows = process.platform === 'win32';
  const direct = isAbsolute(command) || windows && win32.isAbsolute(command);
  const extensions = windows && /\.(?:com|exe|bat|cmd)$/i.test(command) ? [''] : windows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map(value => value.toLowerCase()).filter(value => ['.com','.exe','.bat','.cmd'].includes(value)) : [''];
  const candidates=direct?[command]:(env.PATH ?? env.Path ?? '').split(windows ? ';' : delimiter).flatMap(entry=>{
    const directory=entry.replace(/^"(.*)"$/, '$1');
    return !directory||!isAbsolute(directory)?[]:extensions.map(extension=>resolve(join(directory,command+extension)));
  });
  let problem: 'missing'|'broken'|'blocked'='missing';
  for(const path of candidates){
    try {
      const node=lstatSync(path);
      let target;
      try {target=statSync(path);}
      catch(error){
        if(node.isSymbolicLink()&&['ENOENT','ENOTDIR','ELOOP'].includes((error as NodeJS.ErrnoException).code??'')){if(problem==='missing')problem='broken';continue;}
        problem='blocked';continue;
      }
      if(!target.isFile()){problem='blocked';continue;}
      accessSync(path,constants.X_OK);return {state:'executable',path};
    }catch(error){if(!['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))problem='blocked';}
  }
  return {state:problem};
}
export function resolveClaudeLauncher(env: NodeJS.ProcessEnv): NativeCliDetection {
  const command = env.CLAUDE_CODE_EXECUTABLE || (process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (!(isAbsolute(command) || process.platform === 'win32' && win32.isAbsolute(command) || /^[a-z0-9_.-]+$/i.test(command))) {
    return {state: 'missing'};
  }
  const found = diagnoseNativeCli(command, env);
  if (found.state !== 'missing' || env.CLAUDE_CODE_EXECUTABLE || process.platform === 'win32' || !env.HOME || !isAbsolute(env.HOME)) return found;
  // Claude Code's own installers can leave the launcher outside PATH: the local install is reached
  // through a shell alias, and ~/.local/bin is often added only in an interactive shell's rc file.
  for (const path of [join(env.HOME, '.claude', 'local', 'claude'), join(env.HOME, '.local', 'bin', 'claude')]) {
    const known = diagnoseNativeCli(path, env);
    if (known.state === 'executable') return known;
  }
  return found;
}

export function diagnoseRuntimePrerequisites(cli: Cli, env: NodeJS.ProcessEnv = process.env): Pick<NonNullable<CliStatus['diagnostics']>, 'executable' | 'requiredDependency'> {
  if (cli !== 'claude') return {executable: diagnoseNativeCli(runtimeCatalog[cli].command, env).state};
  const executable = resolveClaudeLauncher(env).state;
  return {executable, ...(env.CLAUDE_CODE_EXECUTABLE && executable !== 'executable' ? {requiredDependency: 'claude-override-unavailable'} : {})};
}

/**
 * Claude Code reads its profile directory, gateway and credentials from these variables. People
 * often export them in a shell startup file, which a desktop app never runs.
 */
export const claudeShellVariables = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_PROFILE', 'AWS_REGION', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION'];

let pendingLogin: Promise<{ path: string; values: Record<string, string> }> | undefined;
/**
 * Recheck local desktop launchers without replacing explicit choices or the daemon's PATH. For
 * Claude Code, also adopt the profile and credential variables the user's login shell sets.
 */
export async function refreshDesktopRuntimePath(cli: Cli, runtimeEnv?: Record<string, string>): Promise<Record<string, string> | undefined> {
  if (process.platform !== 'darwin' || productEnv('DESKTOP') !== '1') return runtimeEnv;
  const env = { ...process.env, ...runtimeEnv };
  const home = homedir();
  if (!isAbsolute(home)) return runtimeEnv;
  // A long-running desktop worker may see a stale, but still executable,
  // Claude installation. Honor a pin; otherwise use today's login-shell order
  // for both catalog checks and new sessions.
  const refreshPath = !Object.hasOwn(runtimeEnv ?? {}, 'PATH') &&
    !(cli === 'claude' ? env.CLAUDE_CODE_EXECUTABLE : diagnoseRuntimePrerequisites(cli, env).executable === 'executable');
  if (!refreshPath && cli !== 'claude') return runtimeEnv;

  const { PATH, SHELL, USER, LOGNAME, LANG, TERM, TMPDIR, ZDOTDIR } = process.env;
  // Concurrent checks share one probe; the next check can see newly installed
  // tools. Never send request-specific variables or daemon secrets to the shell.
  const login = await (pendingLogin ??= loginShellEnvironment({ HOME: home, PATH, SHELL, USER, LOGNAME, LANG, TERM, TMPDIR, ZDOTDIR }, home, claudeShellVariables)
    .finally(() => { pendingLogin = undefined; }));
  // Variables Mandala or the runtime configuration already set win over the shell's.
  const adopted = cli === 'claude' ? Object.fromEntries(Object.entries(login.values).filter(([name, value]) => value && env[name] === undefined)) : {};
  let next = Object.keys(adopted).length ? { ...runtimeEnv, ...adopted } : runtimeEnv;
  if (!refreshPath) return next;
  const candidates = login.path.split(delimiter).filter(isAbsolute);
  if (cli === 'opencode') candidates.push(join(home, '.opencode', 'bin'));
  const existing = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const refreshed = [...new Set(cli === 'claude' ? [...candidates, ...existing] : [...existing, ...candidates])].join(delimiter);
  if (diagnoseRuntimePrerequisites(cli, { ...env, ...adopted, PATH: refreshed }).executable === 'executable') next = { ...next, PATH: refreshed };
  return next;
}

export function resolveNativeCli(command: string, env: NodeJS.ProcessEnv = process.env): string {
  const found=diagnoseNativeCli(command,env);
  if(found.state==='executable')return found.path;
  throw Object.assign(new Error(isAbsolute(command) || process.platform==='win32'&&win32.isAbsolute(command)? `${command} not found` : `${command} not found in explicit PATH directories`),{code:'ENOENT'});
}

const registeredPathScript = Buffer.from(`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::WriteLine([Environment]::GetEnvironmentVariable('Path', 'Machine'))
[Console]::WriteLine([Environment]::GetEnvironmentVariable('Path', 'User'))
`, 'utf16le').toString('base64');

function registeredWindowsPath(): string[] {
  try {
    const output = execFileSync(windowsSystemBinary('powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', registeredPathScript],
      { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] });
    return output.split(/[;\r\n]+/).map(entry => entry.trim().replace(/^"(.*)"$/, '$1'))
      .filter(directory => win32.isAbsolute(directory) && win32.parse(directory).root.length > 1);
  } catch { return []; }
}

function resolveWindowsLaunch(command: string, env: NodeJS.ProcessEnv, refreshWindowsPath: boolean): string {
  try { return resolveNativeCli(command, env); }
  catch (error) {
    if (!refreshWindowsPath || productEnv('DESKTOP') !== '1' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Desktop backends outlive installers that update the registered PATH.
    const registered = registeredWindowsPath();
    if (!registered.length) throw error;
    env.PATH = [env.PATH ?? env.Path, ...registered].filter(Boolean).join(';');
    return resolveNativeCli(command, env);
  }
}

// Native CLI adapters always use three pipes; cross-spawn also resolves/escapes Windows npm shims.
export function spawn(command: string, args: string[], { refreshWindowsPath = false, catalogRuntime, ...options }: SpawnOptionsWithoutStdio & {
  stdio: 'pipe'; refreshWindowsPath?: boolean; catalogRuntime?: Cli;
}): ChildProcessWithoutNullStreams {
  if (process.platform === 'win32') process.env.comspec = windowsSystemBinary('cmd.exe');
  // Native tools can use PWD before their protocol session supplies cwd.
  const cwd = typeof options.cwd === 'string' || options.cwd === undefined ? resolve(options.cwd ?? process.cwd()) : fileURLToPath(options.cwd);
  const env = { ...(options.env ?? process.env), PWD: cwd };
  // Unix built-ins use the same ordered absolute PATH candidates as diagnostics.
  // Custom commands and explicit paths keep their existing launch semantics.
  const executable = process.platform === 'win32' ? resolveWindowsLaunch(command, env, refreshWindowsPath)
    : catalogRuntime && runtimeCatalog[catalogRuntime].command === command ? resolveNativeCli(command, env) : command;
  const child = crossSpawn(executable, args, { ...options, env, windowsHide: true }) as ChildProcessWithoutNullStreams;
  if (process.platform === 'win32') {
    const kill = child.kill.bind(child);
    child.kill = signal => {
      if (signal === 0 || !child.pid || child.exitCode !== null || child.signalCode !== null) return kill(signal);
      // npm shims add cmd.exe as a parent; stop its tree so the actual native CLI cannot remain orphaned.
      try { execFileSync(windowsSystemBinary('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); return true; }
      catch { return kill(signal); }
    };
  }
  return child;
}
