import { afterEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { probeClaudeAccount, resolveClaudeLauncher, verifyClaudeBridge } from '../server/claude-bridge';

const roots: string[] = [];
async function scratch() {
  const root = await mkdtemp(join(tmpdir(), 'mandala-claude-bridge-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, {recursive: true, force: true})));
});

it.skipIf(process.platform === 'win32')('binds the first installed Claude and ignores a competing ACP adapter on PATH', async () => {
  const selected = await scratch(), competing = await scratch();
  for (const root of [selected, competing]) await writeFile(join(root, 'claude'), '', {mode: 0o700});
  await writeFile(join(selected, 'claude-agent-acp'), '', {mode: 0o700});
  const env = {PATH: [selected, competing].join(delimiter)};
  expect(resolveClaudeLauncher(env)).toEqual({state: 'executable', path: join(selected, 'claude')});
  expect(resolveClaudeLauncher({...env, CLAUDE_CODE_EXECUTABLE: join(competing, 'claude')}))
    .toEqual({state: 'executable', path: join(competing, 'claude')});
  expect(resolveClaudeLauncher({...env, CLAUDE_CODE_EXECUTABLE: './claude'})).toEqual({state: 'missing'});
});

it('refuses to launch missing or modified bridge bytes', async () => {
  const file = join(await scratch(), 'claude-agent-acp.mjs');
  const bytes = 'a known bridge fixture';
  const expected = createHash('sha256').update(bytes).digest('hex');
  await expect(verifyClaudeBridge(file, expected)).rejects.toMatchObject({code: 'claude-bridge-missing'});
  await writeFile(file, bytes);
  await expect(verifyClaudeBridge(file, expected)).resolves.toBeUndefined();
  await writeFile(file, bytes + '!');
  await expect(verifyClaudeBridge(file, expected)).rejects.toMatchObject({code: 'claude-bridge-integrity'});
});

it.skipIf(process.platform === 'win32')('rejects redirects even when the target bytes match', async () => {
  const root = await scratch(), file = join(root, 'bridge.mjs'), target = join(root, 'target.mjs');
  const expected = createHash('sha256').update('bytes').digest('hex');
  await writeFile(target, 'bytes');
  await symlink(target, file);
  await expect(verifyClaudeBridge(file, expected)).rejects.toMatchObject({code: 'claude-bridge-integrity'});
});

it.skipIf(process.platform === 'win32')('finds Claude Code installed outside PATH by its own installers', async () => {
  const home = await scratch(), empty = await scratch();
  await import('node:fs/promises').then(fs => fs.mkdir(join(home, '.claude', 'local'), {recursive: true}));
  expect(resolveClaudeLauncher({PATH: empty, HOME: home})).toEqual({state: 'missing'});
  await writeFile(join(home, '.claude', 'local', 'claude'), '', {mode: 0o700});
  expect(resolveClaudeLauncher({PATH: empty, HOME: home})).toEqual({state: 'executable', path: join(home, '.claude', 'local', 'claude')});
  // An explicit override is never silently replaced.
  expect(resolveClaudeLauncher({PATH: empty, HOME: home, CLAUDE_CODE_EXECUTABLE: join(empty, 'claude')})).toEqual({state: 'missing'});
});

it.skipIf(process.platform === 'win32')('a signed-out Claude profile is not reported as needing sign-in when another credential is configured', async () => {
  const root = await scratch(), config = join(root, 'profile'), executable = join(root, 'claude');
  await writeFile(executable, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({loggedIn:false,authMethod:'none',configDirectory:${JSON.stringify(config)}}));process.exit(1);`, {mode: 0o700});
  const clean = Object.fromEntries(['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY'].map(name => [name, '']));
  const probe = (env: Record<string, string> = {}) => probeClaudeAccount(executable, {cwd: root, env: {...clean, ...env}} as never);
  expect(await probe()).toBe(false);
  expect(await probe({ANTHROPIC_AUTH_TOKEN: 'set'})).toBeUndefined();
  await (await import('node:fs/promises')).mkdir(config);
  await writeFile(join(config, 'settings.json'), JSON.stringify({env: {ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_AUTH_TOKEN: 'set'}}));
  expect(await probe()).toBeUndefined();
  await writeFile(join(config, 'settings.json'), JSON.stringify({apiKeyHelper: '~/bin/key'}));
  expect(await probe()).toBeUndefined();
  await writeFile(join(config, 'settings.json'), JSON.stringify({theme: 'dark'}));
  expect(await probe()).toBe(false);
});
