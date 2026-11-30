import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { readConfig, writeConfig } from '../server/config';

// The built-in project blueprint was removed. Homes written by older versions still carry its
// settings; they must load normally and lose those fields on the next save.
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

test('older blueprint settings are ignored on read and dropped on the next write', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mandala-retired-blueprint-')); homes.push(home);
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    version: 2, blueprintDefaultEnabled: true, agents: [],
    projects: [{ id: 'atlas', name: 'Atlas', cwd: home, agentIds: [], resources: [], mcp: [], skills: [], blueprintEnabled: true, planId: 'atlas-plan' }],
  }));
  const { config, revision } = await readConfig(home);
  expect(config).not.toHaveProperty('blueprintDefaultEnabled');
  expect(config.projects[0]).toMatchObject({ id: 'atlas', name: 'Atlas' });
  expect(config.projects[0]).not.toHaveProperty('blueprintEnabled');
  expect(config.projects[0]).not.toHaveProperty('planId');
  await writeConfig(home, { ...config, projects: config.projects.map(project => ({ ...project, name: 'Atlas 2' })) }, revision);
  const saved = readFileSync(join(home, 'config.json'), 'utf8');
  expect(saved).toContain('Atlas 2');
  expect(saved).not.toMatch(/blueprintEnabled|blueprintDefaultEnabled|planId/);
});
