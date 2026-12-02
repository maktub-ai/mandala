import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {_electron, expect} from '@playwright/test';
import {controlService, readRuntimeBuild, readServiceRecord} from '../desktop/service-discovery';
import {readConfig, ensureMandalaConfig, writeConfig} from '../server/config';
import {openDesktopAccounts} from '../server/desktop-accounts';
import {ensureMandalaConversation} from '../server/mandala';
import {createSessionManager} from '../server/sessions';
import {openStore} from '../server/store';
import type {Conversation} from '../shared/types';

const appPath = process.argv[2] && resolve(process.argv[2]);
if (!appPath || !['darwin', 'win32'].includes(process.platform))
  throw new Error('Pass the path to the unpacked Mandala.app or the directory that contains Mandala.exe.');
const mac = process.platform === 'darwin';
const executablePath = mac ? join(appPath, 'Contents', 'MacOS', 'Mandala') : join(appPath, 'Mandala.exe');
const runtime = mac ? join(appPath, 'Contents', 'Resources', 'runtime') : join(appPath, 'resources', 'runtime');
const build = readRuntimeBuild(runtime);
assert.ok(build, 'Valid package build information');
const home = await mkdtemp(join(tmpdir(), 'mandala-collaboration-smoke-'));
const workspace = join(home, 'project');
const index = join(home, 'native-index');
await Promise.all([mkdir(workspace, {mode: 0o700}), mkdir(index, {mode: 0o700})]);

const workerId = 'smoke-worker';
const projectId = 'smoke-project';
const taskTitle = 'Review the staging invoice';
const chatTitle = 'Original staging invoice review';
const accountOrigin = 'http://127.0.0.1:9';
const account = {id: randomUUID(), username: 'collaboration-smoke', createdAt: new Date().toISOString()};
const marker = 'INVOICE-' + randomUUID().slice(0, 8).toUpperCase();

async function seed() {
  const initial = await readConfig(home);
  await writeConfig(home, {...initial.config, runtimes: ['codex'],
    agents: [{id: workerId, name: 'Review worker', defaultCli: 'codex', models: {}, mcp: [], skills: [],
      runtime: {codex: {fullAccess: false}}, instructions: 'Use the synthetic messages in this conversation. Reply to requests about the established value. Do not read files or run commands.'}],
    projects: [{id: projectId, name: 'Staging demo', cwd: workspace, agentIds: [workerId], resources: [], mcp: [], skills: []}],
    system: {cli: 'codex', automaticTitles: false, automaticTaskProgress: false, memoryCapture: false, skillLearning: false},
  }, initial.revision);
  const {config} = await ensureMandalaConfig(home);
  const store = openStore(home);
  const manager = createSessionManager(store, async () => config, undefined, undefined, home);
  try {
    const main = ensureMandalaConversation(store, config);
    const old = store.createConversation({projectId, agentId: workerId, cli: 'codex', model: null});
    store.renameConversation(old.id, chatTitle, 'user');
    const invocationId = randomUUID();
    const event = store.appendEvent(main.id, 'user', {text: 'Keep a task for the synthetic staged invoice.', invocationId});
    const task = await manager.coordination.create({agentId: main.agentId, conversationId: main.id, invocationId, humanEventId: event.id},
      {goal: taskTitle, projectId, criteria: [{id: 'verify', text: 'Confirm the invoice number', checkRef: null}]}, invocationId);
    manager.taskService.attachExecution({userId: store.ownerUserId}, task.id, task.revision, old.id, randomUUID());
    openDesktopAccounts(home, accountOrigin).activate({
      user: account, token: randomUUID(), expiresAt: Date.now() + 3600000, csrfToken: randomUUID(),
    }, true);
    return {main, old};
  } finally { await manager.close(); store.close(); }
}

const {main, old} = await seed();
const env: Record<string,string> = {};
for (const [name,value] of Object.entries(process.env)) if (value!==undefined) env[name]=value;
Object.assign(env,{MANDALA_HOME:home,OPEN_MANA_HOME:home,CODEX_SQLITE_HOME:index});
for (const key of Object.keys(env)) if (key.startsWith('MANDALA_ACCOUNT_') || key === 'NODE_OPTIONS') delete env[key];
env.MANDALA_ACCOUNT_ORIGIN = accountOrigin;
const app = await _electron.launch({executablePath, env, timeout: 30000});
const db = new DatabaseSync(join(home, 'state.sqlite'), {readOnly: true});
try {
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  const origin = new URL(page.url()).origin;
  await expect.poll(() => page.evaluate(async () => {
    const response = await fetch('/auth/session');
    const session = await response.json();
    return {status: response.status, accountId: session.user?.id, error: session.error};
  }), {timeout: 20000, message: 'Signed into the isolated test workspace ' + home}).toMatchObject({status: 200, accountId: account.id});
  const gateway = readServiceRecord(join(home, 'account-gateway'));
  assert.ok(gateway, 'Desktop gateway started');
  assert.deepEqual((await controlService(gateway, 'probe')).build, build, 'Running desktop gateway matches the package');
  await page.evaluate(() => localStorage.setItem('mana-language', 'en'));
  const events = (id: string) => db.prepare('SELECT kind,data FROM events WHERE conversationId=? AND superseded=0 ORDER BY id').all(id)
    .map(row => ({kind: row.kind, data: JSON.parse(String(row.data))}));
  const conversation = (id: string): Conversation => JSON.parse(String(db.prepare('SELECT data FROM conversations WHERE id=?').get(id)?.data));
  const finalText = (id: string) => events(id).filter(row => row.kind === 'tool' && row.data.method === 'item/completed')
    .map(row => row.data.params?.item).filter(item => item?.type === 'agentMessage' && item.phase === 'final_answer')
    .map(item => item.text).join('\n');
  const replay = (text: string) => events(main.id).some(row => row.kind === 'user' && row.data.agentMessage?.direction === 'reply' && row.data.text?.includes(text));
  const input = page.getByRole('textbox', {name: /^(Message|消息)$/});
  const send = async (text: string) => {
    await input.fill(text);
    await page.getByRole('button', {name: /^(Send message|发送消息)$/}).click();
  };

  await page.goto(origin + '/?conversation=' + old.id);
  await send('For this synthetic staging review, remember this invoice number and reply with it: ' + marker);
  await expect.poll(() => conversation(old.id).status === 'idle' && finalText(old.id).includes(marker), {timeout: 120000}).toBe(true);
  const originalNativeId = conversation(old.id).nativeId;
  assert.ok(originalNativeId, 'Worker has a persisted native session');

  // Hold only native capability discovery. Collaboration data and workspace references still use the packaged service.
  let releaseCatalog!: () => void;
  const catalogMayFinish = new Promise<void>(resolve => {releaseCatalog = resolve;});
  let catalogStarted = false;
  await page.route(url => url.pathname === '/api/conversations/' + main.id + '/references' && !url.search,
    async route => {catalogStarted = true; await catalogMayFinish; await route.continue().catch(() => {});});
  try {
    await page.goto(origin + '/mandala?conversation=' + main.id);
    const panel = page.locator('.mandala-panels');
    await expect.poll(() => catalogStarted, {timeout: 10000}).toBe(true);
    if (!await panel.isVisible()) await page.getByRole('button', {name: /^(Expand right sidebar|展开右侧栏)$/}).click();
    const task = panel.locator('.mandala-collab-task').filter({hasText: taskTitle});
    await input.fill('Preserve this draft');
    await task.locator('.mandala-collab-task-head').hover();
    const taskReference = task.getByRole('button', {name: new RegExp('^(Reference |引用 )' + taskTitle + '$')});
    await expect(taskReference).toBeEnabled({timeout: 6000});
    await taskReference.click();
    const removeTask = page.getByRole('button', {name: new RegExp('^(Remove reference |移除引用 )' + taskTitle + '$')});
    await expect(removeTask).toBeVisible();
    await removeTask.click();
    const toggle = task.locator('.mandala-collab-task-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    const chatReference = task.locator('[data-chat-id="' + old.id + '"]').getByRole('button', {name: new RegExp('^(Reference |引用 )' + chatTitle + '$')});
    await expect(chatReference).toBeEnabled();
    await chatReference.hover();
    await chatReference.dragTo(input);
    const card = page.locator('.composer-conversation-reference').filter({hasText: chatTitle});
    await expect(card).toBeVisible();
    await expect(input).toHaveValue('Preserve this draft');
    await card.getByRole('combobox', {name: /^(Conversation reference mode|对话引用方式)$/}).click();
    await page.getByRole('option', {name: /^(Ask this conversation|向此对话提问)$/}).click();
  } finally { releaseCatalog(); }

  const ask = 'What invoice number did you record earlier? Begin your answer with Confirmed.';
  await send(ask);
  const inquiries = () => db.prepare('SELECT target_conversation_id,text,reply,reply_state FROM agent_messages WHERE source_conversation_id=? ORDER BY rowid').all(main.id);
  await expect.poll(() => inquiries().map(row => row.target_conversation_id), {timeout: 15000}).toEqual([old.id]);
  await expect.poll(() => inquiries()[0]?.reply, {timeout: 120000}).toContain(marker);
  await expect.poll(() => replay(marker) && inquiries()[0]?.reply_state === 'consumed', {timeout: 120000}).toBe(true);
  await expect(page.getByText(marker, {exact: false}).last()).toBeVisible();

  await send('帮我接着问一下刚才那个 Agent。请它再核对原编号，并以 RECHECK 开头。');
  await expect.poll(() => inquiries().map(row => row.target_conversation_id), {timeout: 120000}).toEqual([old.id, old.id]);
  await expect.poll(() => inquiries()[1]?.reply, {timeout: 120000}).toMatch(new RegExp('RECHECK[\\s\\S]*' + marker));
  await expect.poll(() => replay('RECHECK') && inquiries()[1]?.reply_state === 'consumed', {timeout: 120000}).toBe(true);
  assert.equal(conversation(old.id).nativeId, originalNativeId, 'Follow-up used the original native thread');
  assert.ok(new Set(events(old.id).filter(row => row.kind === 'tool' && row.data.method === 'turn/completed').map(row => row.data.params.turn.id)).size >= 3);
  assert.equal(db.prepare('SELECT count(*) AS count FROM conversations').get()?.count, 2, 'No replacement chat was created');
  console.log(JSON.stringify({build, references: 'clicked and dragged with catalog pending', followUps: 'explicit and conversational, same native thread', reply: 'visible in main chat', home}));
} finally {
  db.close();
  await app.close();
  const gateway = readServiceRecord(join(home, 'account-gateway'));
  if (gateway) await controlService(gateway, 'stop');
}

