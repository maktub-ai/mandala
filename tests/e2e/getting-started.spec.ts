import { test, expect, type Page, type APIRequestContext } from '@playwright/test';

import type { CliStatus } from '../../shared/types';
type Probe = CliStatus;
async function emptyWorkspace(page: Page, request: APIRequestContext) {
  await page.route(url => url.pathname === '/api/conversations', route => route.request().method() === 'GET' ? route.fulfill({ json: [] }) : route.continue());
  const { config, revision } = await (await request.get('/api/config')).json();
  expect((await request.put('/api/config', { data: { revision, config: { ...config, runtimes: ['codex', 'omp'], projects: [], agents: config.agents.filter((agent: any) => agent.systemRole).map((agent: any) => ({ ...agent, defaultCli: 'codex' })) } } })).ok()).toBe(true);
  await page.route('**/api/models?*', route => route.fulfill({ json: [{ id: 'synthetic-model', label: 'Synthetic model', isDefault: true, supportedReasoningEfforts: ['low', 'high'] }] }));
}
async function probes(page: Page, statuses: () => Record<string, Probe>) {
  const seen: string[] = [];
  await page.route('**/api/cli/status?*', route => { const cli = new URL(route.request().url()).searchParams.get('cli')!; seen.push(cli); return route.fulfill({ json: statuses()[cli] ?? { status: 'unavailable', version: null } }); });
  return seen;
}
const submissions = (page: Page) => { const posts: string[] = []; page.on('request', request => { if (request.method() === 'POST' && /\/api\/conversations(?:\/[^/]+\/(queue|continue))?$/.test(new URL(request.url()).pathname)) posts.push(request.url()); }); return posts; };

test('first use finds ready CLIs, adopts the choice for Mandala and opens Mandala without sending', async ({ page, request }) => {
  await emptyWorkspace(page, request);
  const seen = await probes(page, () => ({ codex: { status: 'login-required', version: 'codex 1' }, claude: { status: 'ready', version: 'claude 1' } }));
  const posts = submissions(page);
  await page.goto('/');
  const guide = page.getByRole('region', { name: '开始使用 Mandala', exact: true });
  await expect(guide).toBeVisible();
  await expect(guide.getByRole('button', { name: '下一步', exact: true })).toBeEnabled();
  expect(new Set(seen).size).toBeGreaterThanOrEqual(14);
  // The ready CLI is checked even though it is not enabled yet; the signed-out one explains how to sign in.
  await expect(guide.getByRole('checkbox', { name: /^Claude Code/ })).toHaveAttribute('aria-checked', 'true');
  await expect(guide.getByRole('checkbox', { name: /^Claude Code/ })).toContainText('claude 1');
  const codex = guide.getByRole('checkbox', { name: /^Codex/ });
  await expect(codex).toHaveAttribute('aria-disabled', 'true');
  await expect(codex).toContainText('codex login');
  await codex.click({ force: true });
  await expect(codex).toHaveAttribute('aria-checked', 'false');
  // One connected tool still gets the role step, because its models are the user's call.
  await guide.getByRole('button', { name: '下一步', exact: true }).click();
  await expect(guide.getByRole('heading', { name: '谁用哪个工具', exact: true })).toBeVisible();
  await guide.getByRole('combobox', { name: 'Mandala 使用的模型', exact: true }).click();
  await page.getByRole('listbox').locator('[role="option"][data-value="synthetic-model"]').click();
  await guide.getByRole('combobox', { name: 'Mandala 的思考强度', exact: true }).click();
  await page.getByRole('listbox').locator('[role="option"][data-value="high"]').click();
  await expect(guide.getByRole('combobox', { name: '后台系统任务使用的模型', exact: true })).toBeVisible();
  await guide.getByRole('combobox', { name: '后台系统任务的思考强度', exact: true }).click();
  await page.getByRole('listbox').locator('[role="option"][data-value="low"]').click();
  await guide.getByRole('button', { name: '下一步', exact: true }).click();
  await expect(guide.getByRole('heading', { name: '记忆和后台任务', exact: true })).toBeVisible();
  await expect(guide).toContainText('用「Claude Code」运行');
  await expect(guide.getByRole('switch', { name: /^记忆/ })).toBeChecked();
  await expect(guide.getByRole('switch', { name: /^自动给对话起标题/ })).not.toBeChecked();
  await guide.getByRole('switch', { name: /^自动给对话起标题/ }).check();
  await guide.getByRole('button', { name: '开始使用', exact: true }).click();
  await expect(page).toHaveURL(/\/mandala\?conversation=/);
  await expect(page.getByRole('region', { name: 'Mandala 开场白', exact: true })).toContainText('最后由你来验收');
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
  const saved = (await (await request.get('/api/config')).json()).config;
  expect(saved.runtimes).toContain('claude');
  expect(saved.agents.find((agent: any) => agent.id === saved.mandala.agentId)).toMatchObject({ defaultCli: 'claude', models: { claude: 'synthetic-model' }, defaultEffort: { cli: 'claude', model: 'synthetic-model', effort: 'high' } });
  expect(saved.system.model).toBeUndefined();
  expect(saved.system.effort).toBe('low');
  expect(saved.system).toMatchObject({ cli: 'claude', automaticTitles: true, memory: { language: 'zh-CN', request: { generate: true, read: true } } });
  expect(posts).toEqual([]);
  await page.goto('/');
  await expect(page.getByRole('region', { name: '开始使用 Mandala', exact: true })).toHaveCount(0);
});

test('a CLI that finishes signing in becomes selectable after checking again', async ({ page, request }) => {
  await emptyWorkspace(page, request);
  let signedIn = false;
  await probes(page, () => ({ codex: { status: signedIn ? 'ready' : 'login-required', version: 'codex 1' } }));
  await page.goto('/');
  const guide = page.getByRole('region', { name: '开始使用 Mandala', exact: true });
  await expect(guide.getByRole('button', { name: '先勾选一个工具', exact: true })).toBeDisabled();
  signedIn = true;
  await guide.getByRole('button', { name: '处理好了，重新检测', exact: true }).click();
  await expect(guide.getByRole('checkbox', { name: /^Codex/ })).toHaveAttribute('aria-checked', 'true');
  await expect(guide.getByRole('button', { name: '下一步', exact: true })).toBeEnabled();
});

for (const theme of ['light', 'dark']) test('failed checks stay visible and the guide fits a narrow ' + theme + ' viewport', async ({ page, request }) => {
  await emptyWorkspace(page, request);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(value => localStorage.setItem('mana-theme', value), theme);
  await page.route('**/api/status', route => route.fulfill({ json: { service: 'openmana', status: 'ready' } }));
  await page.route('**/api/cli/status?*', route => route.fulfill({ status: 503, json: { error: 'Synthetic detection failure' } }));
  await page.goto('/');
  const guide = page.getByRole('region', { name: '开始使用 Mandala', exact: true });
  await expect(guide.getByRole('alert')).toContainText('Synthetic detection failure');
  await expect(guide).toContainText('检测没有完成');
  await expect(guide.getByText('运行环境诊断')).toHaveCount(0);
  await expect(guide.getByRole('button', { name: '手动配置', exact: true })).toBeEnabled();
  await expect(guide.getByRole('button', { name: '重新检测', exact: true })).toBeEnabled();
  await expect(page.locator('.cli-notice')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a configured ACP runtime opens chat preparation directly', async ({ page, request }) => {
  await emptyWorkspace(page, request);
  const { config, revision } = await (await request.get('/api/config')).json();
  expect((await request.put('/api/config', { data: { revision, config: { ...config, projects: [], runtimes: ['gemini'], agents: [...config.agents, { id: 'gemini-agent', name: 'Gemini helper', instructions: '', defaultCli: 'gemini', models: {}, mcp: [], skills: [] }] } } })).ok()).toBe(true);
  await page.route('**/api/cli/status?*', route => route.fulfill({ json: { status: 'ready', version: 'fixture' } }));
  await page.goto('/');
  await expect(page.getByRole('region', { name: '开始使用 Mandala', exact: true })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: '当前 CLI', exact: true })).toHaveAttribute('data-value', 'gemini');
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
});

test('settings reopen the guide on a workspace that already has data', async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem('mana-chat-preferences', JSON.stringify({ projectId: '', agentId: '', cli: 'codex', model: '', effort: '', onboardingCompleted: true })));
  await page.route('**/api/cli/status?*', route => route.fulfill({ json: { status: 'ready', version: 'fixture' } }));
  await page.goto('/settings/general');
  await page.getByRole('button', { name: '打开新手指引', exact: true }).click();
  const guide = page.getByRole('region', { name: '开始使用 Mandala', exact: true });
  await expect(guide).toBeVisible();
  await expect(page).toHaveURL(/\/\?welcome=1$/);
  await guide.getByRole('button', { name: '按推荐设置直接开始', exact: true }).click();
  await expect(guide).toHaveCount(0);
  await expect(page).toHaveURL(/\/mandala\?conversation=/);
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
});

test('several ready tools: connect them, then choose Mandala\'s tool and the background tool separately',async({page,request})=>{
 await emptyWorkspace(page,request);
 await probes(page,()=>Object.fromEntries(['codex','omp','gemini','cursor'].map(cli=>[cli,{status:'ready',version:'fixture'}])));
 await page.goto('/?welcome=1');
 const guide=page.getByRole('region',{name:'开始使用 Mandala',exact:true});
 // Registered tools stay connected; newly found ready ones are checked and can be unchecked.
 await expect(guide.getByRole('checkbox',{name:/^Codex/})).toContainText('已接入');
 await expect(guide.getByRole('checkbox',{name:/^Gemini CLI/})).toHaveAttribute('aria-checked','true');
 await guide.getByRole('checkbox',{name:/^Cursor/}).click();
 await expect(guide.getByRole('checkbox',{name:/^Cursor/})).toHaveAttribute('aria-checked','false');
 await guide.getByRole('button',{name:'下一步',exact:true}).click();
 await expect(guide.getByRole('heading',{name:'谁用哪个工具',exact:true})).toBeVisible();
 await expect(guide.getByRole('combobox',{name:'Mandala 使用的工具',exact:true})).toHaveAttribute('data-value','codex');
 const system=guide.getByRole('combobox',{name:'后台系统任务使用的工具',exact:true});
 await expect(system).toHaveAttribute('data-value','');
 await system.click();
 await expect(page.getByRole('listbox').locator('[role="option"][data-value="cursor"]')).toHaveCount(0);
 await page.getByRole('listbox').locator('[role="option"][data-value="gemini"]').click();
 await guide.getByRole('combobox',{name:'后台系统任务使用的模型',exact:true}).click();
 await page.getByRole('listbox').locator('[role="option"][data-value="synthetic-model"]').click();
 await guide.getByRole('button',{name:'下一步',exact:true}).click();
 await expect(guide).toContainText('用「Gemini CLI」运行');
 await guide.getByRole('switch',{name:/^记忆/}).uncheck();
 await guide.getByRole('switch',{name:/^自动给对话起标题/}).uncheck();
 await guide.getByRole('button',{name:'开始使用',exact:true}).click();
 await expect(page).toHaveURL(/\/mandala\?conversation=/);
 const saved=(await(await request.get('/api/config')).json()).config;
 expect(saved.runtimes).toEqual(expect.arrayContaining(['codex','omp','gemini']));
 expect(saved.runtimes).not.toContain('cursor');
 expect(saved.system).toMatchObject({cli:'gemini',model:'synthetic-model',automaticTitles:false,memory:{request:{generate:false,read:false}}});
});

test('language can be switched on the first step and is used for memory',async({page,request})=>{
 await emptyWorkspace(page,request);
 await probes(page,()=>({codex:{status:'ready',version:'fixture'}}));
 await page.goto('/?welcome=1');
 await page.getByRole('radio',{name:'English',exact:true}).click();
 const guide=page.getByRole('region',{name:'Get started with Mandala',exact:true});
 await expect(guide.getByRole('heading',{name:'Which AI coding tools to connect',exact:true})).toBeVisible();
 await guide.getByRole('button',{name:'Start with recommended settings',exact:true}).click();
 await expect(page).toHaveURL(/\/mandala\?conversation=/);
 expect((await(await request.get('/api/config')).json()).config.system.memory.language).toBe('en');
 await page.evaluate(()=>localStorage.setItem('mana-language','zh-CN'));
});

test('a fresh Mandala entry offers runtime selection without creating a guessed chat',async({page})=>{
 const fresh={config:{version:2,projects:[],agents:[]},revision:'fresh'};
 await page.route('**/api/config',route=>route.fulfill({json:fresh}));
 await page.route('**/api/mandala',route=>route.fulfill({json:{...fresh,conversation:null}}));
 await page.route(url=>url.pathname==='/api/conversations',route=>route.fulfill({json:[]}));
 await probes(page,()=>({gemini:{status:'ready',version:'fixture'}}));
 await page.goto('/mandala');
 await expect(page.getByRole('region',{name:'开始使用 Mandala',exact:true})).toBeVisible();
 await expect(page).toHaveURL(/welcome=1/);
});
test('system preferences can be saved unselected and preserve a later explicit runtime choice',async({page,request})=>{
 await emptyWorkspace(page,request);
 const current=await(await request.get('/api/config')).json();
 delete current.config.system;
 expect((await request.put('/api/config',{data:current})).ok()).toBe(true);
 await page.goto('/settings/system');
 const runtimes=page.getByRole('combobox',{name:'系统任务执行端',exact:true});
 await expect(runtimes).toHaveAttribute('data-value','');
 await page.getByRole('switch',{name:'自动生成对话标题',exact:true}).check();
 await expect.poll(async()=>{const {config}=await(await request.get('/api/config')).json();return config.system;}).toEqual({automaticTitles:true});
 await runtimes.click();await page.getByRole('listbox').locator('[role="option"][data-value="omp"]').click();
 await expect.poll(async()=>{const {config}=await(await request.get('/api/config')).json();return config.system?.cli;}).toBe('omp');
 await page.reload();
 await page.getByRole('switch',{name:'自动生成对话标题',exact:true}).uncheck();
 await expect.poll(async()=>{const {config}=await(await request.get('/api/config')).json();return config.system;}).toEqual({cli:'omp',automaticTitles:false});
});


test('onboarding distinguishes runtime evidence without claiming first-task readiness', async({page,request})=>{
 await emptyWorkspace(page,request);
 const detail={host:'local',executable:'executable',auth:'not-verified'} as const;
 await probes(page,()=>({
   codex:{status:'ready',version:'c',diagnostics:{...detail,probe:'account',auth:'native-account-ready'}},
   gemini:{status:'ready',version:'g',diagnostics:{...detail,probe:'acp'}},
   cursor:{status:'ready',version:'v',diagnostics:{...detail,probe:'version-only'}},
   omp:{status:'ready',version:'o'},
   hermes:{status:'login-required',version:null,diagnostics:{...detail,probe:'gateway-session',auth:'configuration-required'}},
 }));
 const posts=submissions(page);
 await page.goto('/?welcome=1');
 const guide=page.getByRole('region',{name:'开始使用 Mandala',exact:true});
 await expect(guide.getByRole('button',{name:'下一步',exact:true})).toBeEnabled();
 for(const [runtime,evidence] of [
   ['Codex','账户检查通过'], ['Gemini CLI','连接检查通过'], ['Cursor','仅检查了版本'],
   ['OMP','检测详情不可用'], ['Hermes','需要配置'],
 ]) await expect(guide.getByRole('checkbox',{name:new RegExp('^'+runtime)}).locator('.workspace-status')).toHaveText(evidence);
 // Only a verified account is recommended for Mandala; Codex leads because Claude Code is absent here.
 await guide.getByRole('button',{name:'下一步',exact:true}).click();
 await expect(guide.getByRole('combobox',{name:'Mandala 使用的工具',exact:true})).toHaveAttribute('data-value','codex');
 expect(posts).toEqual([]);
});

test('an installed tool that fails a check stays listed with its reason instead of hiding', async ({ page, request }) => {
  await emptyWorkspace(page, request);
  const detail = { host: 'local', executable: 'executable', probe: 'failed', auth: 'not-verified' } as const;
  await probes(page, () => ({
    claude: { status: 'unavailable', version: null, diagnostics: { ...detail, requiredDependency: 'claude-version-incompatible', nativeVersion: '2.0.1' } },
    codex: { status: 'ready', version: 'codex-cli 0.9.0', diagnostics: { ...detail, probe: 'account', auth: 'native-account-ready' } },
  }));
  await page.goto('/?welcome=1');
  const guide = page.getByRole('region', { name: '开始使用 Mandala', exact: true });
  const claude = guide.getByRole('checkbox', { name: /^Claude Code/ });
  await expect(claude).toHaveAttribute('aria-disabled', 'true');
  await expect(claude).toContainText('版本不兼容');
  await expect(claude).toContainText('更新原生 Claude Code');
  await expect(guide.getByRole('checkbox', { name: /^Codex/ })).toContainText('codex-cli 0.9.0');
  await expect(guide.getByRole('checkbox', { name: /^Codex/ })).toHaveAttribute('aria-checked', 'true');
  await expect(guide.getByRole('button', { name: '处理好了，重新检测', exact: true })).toBeVisible();
});
