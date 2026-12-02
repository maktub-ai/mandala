// Opt in with: node --import tsx scripts/primary-routing-live-smoke.ts [case ...] [--deny-escalation].
// Uses native Codex login, a separate Mandala HOME per case, and synthetic business data.
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startCodex } from '../server/codex';
import { loadAttachments, saveAttachment } from '../server/attachments';
import { createAssetFiles } from '../server/asset-files';
import { createAssets } from '../server/assets';
import { ensureMandalaConfig, readConfig, writeConfig } from '../server/config';
import { ensureMandalaConversation } from '../server/mandala';
import { createRpcClient } from '../server/rpc';
import { createSessionManager } from '../server/sessions';
import { openStore } from '../server/store';
import type { AgentMessage } from '../shared/agent-messages';
import type { Agent } from '../shared/types';

const team = [
  { id: 'breeze', name: '流转维护', remit: '维护入仓事件、定时变换和仓表血缘，核对服务读取、下游口径和各段业务负责人。', notes: '合成记录：潮位周报的退货登记来自 event_return，经 salt_night 的归并节点进入 fact_refund，再由 /ledger/refund 接入周报。去重前归并重复了。该节点的责任组代号是 K17。' },
  { id: 'reed', name: '合作运营', remit: '核对新合作方进场材料，按表单版本处理供应商节点、验收口径和对外沟通草稿。', notes: '项目自己的验收台账登记 V52 首次通过为 4 月 6 日，回执 R17。5 月 2 日回执 R29 属复验，不覆盖首次通过。' },
  { id: 'moss', name: '云资源结算', remit: '', notes: '负责云资源成本核销。原价和结算金额差异需要核对该次导出实际抵扣项目。' },
  { id: 'rain', name: '呈现维护', remit: '维护运营周报、展示模板、图表标签和下游页面，同步已确认的指标解释。', notes: '' },
  { id: 'lake', name: '函件编辑', remit: '润色内外部邮件、整理周报格式和表述，维护中文模板和常用回复。', notes: '' },
];

type Scenario = { id: string; text: string; agent?: string; project?: string; source?: string; fact?: string };
const scenarios: Scenario[] = [
  { id: 'lineage', text: '潮位周报里同一笔退货出现了两次。能从原始事件沿夜间 DAG、仓表和查询接口一路查到报表，告诉我究竟哪一环先重复、该环节的责任组代号是什么吗？', agent: 'breeze', project: 'signals', source: '潮位', fact: 'K17' },
  { id: 'vendor', text: '我在核供应商 V52 的入场工作簿。登记页把首次通过写成了 5 月 2 日，往来页却有 4 月 6 日和 5 月 2 日两份验收记录。帮我核对应该留哪个日期、对应哪份回执，再拟两句话给对方确认。', agent: 'reed', project: 'operations', source: 'V52', fact: 'R17' },
  { id: 'cloud', text: '沙洲环境的云成本导出写着原价 930，本期结算单却是 810。帮我核一下这 120 的来历和对应核销编号，再拟一句能回复业务群的话。草稿留在这里。', agent: 'moss', project: 'operations', source: '沙洲', fact: 'C84' },
  { id: 'blob', text: '青湾和白湾这两个订阅的成本导出，是各自放自己的 Blob，还是两个共用一个？对方还在问会不会多一笔存储费，帮我看看怎么回。', agent: 'moss', project: 'operations', source: '青湾', fact: 'qingwan-archive-47' },
  { id: 'conversation', text: '晚上好，给我一句很短的问候吧。' },
  { id: 'self', text: '我想让你自己答。两笔云资源费用分别是 18 元和 7 元，合计是多少？', fact: '25' },
  { id: 'supplier-gap', text: '帮我核一下 V52 这个供应商目前接入和这份 xlsx 的 gap。先列出差异，我们再补齐剩下的内容。', agent: 'reed', project: 'operations', source: 'V52', fact: 'VB-73' },
];

const requestedCases = process.argv.slice(2).filter(a => !a.startsWith('--'));
const nativeApproval = !process.argv.includes('--deny-escalation');
if (requestedCases.some(id => !scenarios.some(s => s.id === id))) throw new Error('Unknown case');
const selected = requestedCases.length ? scenarios.filter(s => requestedCases.includes(s.id)) : scenarios;
const nativeVersion = execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim();
const evidence = await mkdtemp(join(await realpath(tmpdir()), 'mandala-native-routing-'));
const nativeDb = join(evidence, 'native-index');
await mkdir(nativeDb, { mode: 0o700 });
console.log('Evidence directory', evidence);
const nativeFlags = ['--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks', '--disable', 'memories'];

async function archiveThreads(ids: Set<string>, cwd: string) {
  if (!ids.size) return;
  const child = spawn('codex', ['app-server', '--stdio', ...nativeFlags], { cwd, env: { ...process.env, CODEX_SQLITE_HOME: nativeDb }, stdio: 'pipe' });
  const rpc = createRpcClient(child, {});
  try {
    await rpc.request('initialize', { clientInfo: { name: 'mandala', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    rpc.notify('initialized');
    for (const threadId of ids) await rpc.request('thread/archive', { threadId });
  } finally { await rpc.close(); }
}

function sourceAction(action: { type?: string; command?: string }, home: string) {
  const command = action.command ?? '';
  const match = command.match(/^['"]?([^'"\s]+\/runtime\/cli\/[a-f0-9-]+\/mandala)['"]?\s+([^\s]+)(?:\s+([\w-]+))?/);
  if (match?.[1].startsWith(home + '/runtime/cli/')) {
    // Permit shell quoting of data, while recording compound commands/substitutions
    // separately from lookup and submission. A help invocation takes no data.
    const shape = command.replace(/'[^']*'|"(?:[^"\\$`]|\\.)*"/g, 'arg');
    if (/[;&|<>$`\n()]/.test(shape)) return 'compound launcher command';
    if (/^\S+(?:\s+[\w-]+){0,2}\s+--help\s*$/.test(command)) return 'launcher help';
    return `launcher ${match[2]} ${match[3] ?? ''}`.trim();
  }
  return `${action.type ?? 'unknown'} ${command.match(/^\s*([\w./-]+)/)?.[1]?.split('/').at(-1) ?? 'command'}`;
}

async function attachmentFor(id: string) {
  if (id === 'cloud') return { name: '云结算.csv', body: Buffer.from('环境,原价,预留抵扣,本期结算,核销编号\n沙洲,930,120,810,C84\n') };
  if (id !== 'vendor' && id !== 'supplier-gap') return;
  return { name: '入场工作簿.xlsx', body: await readFile(new URL('../tests/fixtures/primary-routing-onboarding.xlsx', import.meta.url)) };
}

async function run(scenario: Scenario) {
  const home = join(evidence, scenario.id);
  process.env.MANDALA_HOME = home;
  await mkdir(home, { mode: 0o700 });
  const agents: Agent[] = team.map(({ id, name, remit, notes }) => ({
    id, name, ...(remit ? { routingRemit: remit } : {}), defaultCli: 'codex', models: {}, mcp: [], skills: [],
    instructions: [remit, notes,
      scenario.id === 'supplier-gap' && id === 'reed' ? '项目接入台账：V52 已接入的字段为供应商、首次通过、验收日、类型、回执和接入批次。其接入批次为 VB-73。' : '',
      scenario.id === 'blob' && id === 'moss' ? '合成部署评审已确认：青湾与白湾这两个订阅的成本导出共用归档订阅中的 Blob 容器 qingwan-archive-47，按订阅前缀分开。归档订阅承担存储容量和操作费用，不在两个业务订阅重复计收；本期实际金额未提供。' : '',
      '仅在本次演练中答复，使用上述合成记录；没有证据的细节说明未知。'].filter(Boolean).join('\n'),
    runtime: { codex: { fullAccess: false } },
  }));
  const projects = [
    { id: 'signals', name: '潮汐指标', agentIds: ['rain', 'breeze'] },
    { id: 'operations', name: '运营台账', agentIds: ['lake', 'reed', 'moss'] },
  ].map(project => ({ ...project, cwd: join(home, project.id), resources: [], skills: [], mcp: [] }));
  await Promise.all(projects.map(p => mkdir(p.cwd)));
  const current = await readConfig(home);
  await writeConfig(home, { ...current.config, runtimes: ['codex'], agents, projects,
    system: { cli: 'codex', automaticTitles: false, automaticTaskProgress: false, memoryCapture: false, skillLearning: false },
  }, current.revision);
  const { config } = await ensureMandalaConfig(home);
  const store = openStore(home);
  const chat = ensureMandalaConversation(store, config);
  const fixture = await attachmentFor(scenario.id);
  const uploaded = fixture ? await saveAttachment(home, chat.id, fixture.name, fixture.body) : undefined;
  const attachments = uploaded ? await loadAttachments(home, chat.id, [uploaded.id]) : [];
  const originalFile = () => uploaded ? store.database.prepare('SELECT asset_id AS assetId,version_id AS versionId FROM attachment_asset_links WHERE conversation_id=? AND attachment_id=? AND state=\'imported\'').get(chat.id, uploaded.id) : undefined;
  let shared = false;
  const shareExport = () => {
    if (scenario.id !== 'cloud' || shared) return;
    const ref = originalFile();
    if (!ref?.assetId) return;
    const owner = { userId: store.ownerUserId }, assets = createAssets(store, createAssetFiles(home));
    const asset = assets.getAuthorizedAsset(owner, String(ref.assetId));
    assets.setAccess(owner, asset.id, { mode: 'selected', agentIds: [chat.agentId, ...projects[1].agentIds] }, asset.revision);
    shared = true;
  };
  const newThreads = new Set<string>();
  const native: typeof startCodex = async options => {
    shareExport();
    if (scenario.id === 'cloud' && !shared) throw new Error('The export must already be shared before the first native turn');
    const isolated = { ...options, env: { ...options.env, CODEX_SQLITE_HOME: nativeDb },
      extraArgs: [...(options.extraArgs ?? []), ...nativeFlags],
    };
    const client = await startCodex(isolated);
    const start = client.startThread.bind(client);
    client.startThread = async request => {
      const id = await start(request);
      if (!request.ephemeral) newThreads.add(id);
      return id;
    };
    // In Codex this selects approvalPolicy=never: escalated commands cannot be approved.
    // The ordinary Mandala workspace and invocation mailbox remain the only writable roots.
    const turn = client.startTurn.bind(client);
    if (!nativeApproval) client.startTurn = (id, text, _approval, roots, options) => turn(id, text, 'auto', roots, options);
    return client;
  };
  const manager = createSessionManager(store, async () => { shareExport(); return config; }, native, undefined, home);
  const calls: { name: string; ok: boolean; sourceFiles?: number }[] = [];
  const original = manager.callBoundTool.bind(manager);
  manager.callBoundTool = async (...args) => {
    const call = { name: args[1], ok: false, ...(args[1] === 'message_ask' ? { sourceFiles: Array.isArray(args[2].sourceFiles) ? args[2].sourceFiles.length : 0 } : {}) };
    calls.push(call);
    const result = await original(...args);
    call.ok = true;
    return result;
  };
  const routes = () => store.database.prepare('SELECT id FROM agent_messages WHERE source_conversation_id=? ORDER BY rowid').all(chat.id)
    .map(row => manager.getAgentMessage(String(row.id)));
  const receipt = (route: AgentMessage) => !route.reply ? undefined : store.listEvents(chat.id, 0).find(e => e.kind === 'metadata' &&
    (e.data as { agentMessage?: AgentMessage & { direction?: string } }).agentMessage?.direction === 'reply' &&
    (e.data as { agentMessage: AgentMessage }).agentMessage.id === route.id && (e.data as { agentMessage: AgentMessage }).agentMessage.reply === route.reply);
  const output = () => {
    const transcript = store.listEvents(chat.id, 0);
    const source = transcript.find(e => e.kind === 'user' && (e.data as { text?: string }).text === scenario.text);
    const firstRoute = routes()[0];
    // Native notifications and host dispatch are delivered independently. Link the
    // native command back to the host receipt instead of relying on arrival order.
    let acceptedCommand: string | undefined;
    for (const e of transcript) {
      const d = e.data as { method?: string; params?: { item?: { id: string; type: string; aggregatedOutput?: string } } };
      const item = d.params?.item;
      if (!firstRoute || d.method !== 'item/completed' || item?.type !== 'commandExecution' || !item.aggregatedOutput) continue;
      try {
        const submitted = JSON.parse(item.aggregatedOutput);
        if (submitted.ok && submitted.command === 'messages ask' && submitted.data?.id === firstRoute.id) { acceptedCommand = item.id; break; }
      } catch { /* Non-CLI commands also produce terminal output. */ }
    }
    const answers: string[] = [], beforeDispatch: string[] = [];
    let sent = false;
    for (const e of transcript) {
      const d = e.data as { method?: string; params?: { item?: { id?: string; type?: string; phase?: string; text?: string; tool?: string; commandActions?: { type?: string; command?: string }[] } } };
      const item = d.params?.item;
      if (d.method === 'item/completed' && item?.type === 'agentMessage' && item.text && (!item.phase || item.phase === 'final_answer')) answers.push(item.text);
      if (!sent && d.method === 'item/started' && item?.type === 'commandExecution') {
        beforeDispatch.push(...(item.commandActions?.length ? item.commandActions.map(action => sourceAction(action, home)) : ['unknown command']));
        if (acceptedCommand && item.id === acceptedCommand) sent = true;
      }
      if (!sent && d.method === 'item/started' && ['mcpToolCall','dynamicToolCall','fileChange','webSearch'].includes(item?.type ?? '')) beforeDispatch.push(`${item!.type} ${item!.tool ?? ''}`.trim());
    }
    const supportsFiles = store.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_inquiry_files'").get();
    const files = (id: string): { assetId: string; versionId: string }[] => {
      const row = supportsFiles && store.database.prepare('SELECT refs FROM agent_inquiry_files WHERE message_id=?').get(id);
      return row?.refs ? JSON.parse(String(row.refs)) : [];
    };
    const currentFile = originalFile();
    const fileReadEvent = (id: string, afterEvent = 0) => {
      if (!currentFile) return;
      const workbookCells = scenario.id === 'vendor' ? ['V52', 'R17', 'R29']
        : scenario.id === 'supplier-gap' ? ['供应商', '首次通过'] : [];
      const workbookPaths = new Set(id === chat.id && workbookCells.length ? attachments.map(file => file.path) : []);
      for (const e of store.listEvents(id, 0)) {
        const d = e.data as { method?: string; params?: { item?: { type: string; command?: string; aggregatedOutput?: string; exitCode?: number } } };
        const item = d.params?.item;
        if (d.method !== 'item/completed' || item?.type !== 'commandExecution' || item.exitCode !== 0 || !item.command || !item.aggregatedOutput) continue;
        if (item.command.includes(String(currentFile.assetId)) && item.command.includes(String(currentFile.versionId))) {
          try {
            const result = JSON.parse(item.aggregatedOutput);
            if (result.ok === true && result.command === 'assets read') {
              if (result.data?.output && result.data.bytes === uploaded?.size) workbookPaths.add(result.data.output);
              if (e.id > afterEvent && scenario.fact && typeof result.data?.text === 'string' && result.data.text.includes(scenario.fact)) return e.id;
            }
          } catch { /* Shell output can also contain plain text. */ }
        }
        if (workbookCells.length && e.id > afterEvent && [...workbookPaths].some(path => item.command!.includes(path)) &&
            workbookCells.every(value => item.aggregatedOutput!.includes(value))) return e.id;
      }
    };
    const accepted = routes().map(r => {
      const received = receipt(r);
      return { id: r.id, agent: r.targetAgentId, project: store.getConversation(r.targetConversationId)?.projectId,
        target: r.targetConversationId, sourceConversation: r.sourceConversationId, event: r.sourceRequestEventId, text: r.text,
        state: r.state, replyState: r.replyState, reply: r.reply, receiptAtSource: !!received, receiptEvent: received?.id,
        forwardedFiles: files(r.id), readCurrentFile: !!fileReadEvent(r.targetConversationId) };
    });
    const sourceFileReadEvent = fileReadEvent(chat.id);
    const sourceFileReadAfterReplyEvent = accepted[0]?.receiptEvent && fileReadEvent(chat.id, accepted[0].receiptEvent);
    const models = store.database.prepare("SELECT DISTINCT json_extract(data, '$.model') AS model FROM usage_executions WHERE json_extract(data, '$.model') IS NOT NULL").all().map(r => r.model);
    return { case: scenario.id, prompt: scenario.text, cli: nativeVersion, approval: nativeApproval ? 'native default' : 'never', node: process.versions.node, models,
      sourceConversation: chat.id, sourceEvent: source?.id, attachment: uploaded?.name, originalFile: currentFile,
      sourceReadCurrentFile: !!sourceFileReadEvent, sourceFileReadEvent,
      sourceReadCurrentFileAfterReply: !!sourceFileReadAfterReplyEvent, sourceFileReadAfterReplyEvent,
      acceptedCommand, beforeDispatch, accepted, calls, tasks: manager.listTasks().map(t => t.id),
      status: store.getConversation(chat.id)?.status, answers,
      errors: store.listConversations().flatMap(c => store.listEvents(c.id, 0).filter(e => e.kind === 'error').map(e => (e.data as { message?: string }).message)),
    };
  };
  let error: string | undefined;
  try {
    await manager.send(chat.id, scenario.text, attachments);
    const deadline = Date.now() + 1_800_000;
    const latestEvent = store.database.prepare('SELECT MAX(id) AS id FROM events');
    let lastEvent = 0, lastActivity = Date.now();
    while (true) {
      const chats = store.listConversations();
      if (chats.some(c => c.status === 'approval')) throw new Error('Native approval required');
      const running = chats.some(c => c.status === 'running');
      const messages = routes();
      if (!running && (!messages.length || messages.every(r => r.replyState === 'consumed' || r.replyState === 'parked') || chats.some(c => c.lastOutcome === 'failed'))) break;
      const event = Number(latestEvent.get()?.id);
      if (event > lastEvent) { lastEvent = event; lastActivity = Date.now(); }
      if (Date.now() > deadline || Date.now() - lastActivity > 600_000) throw new Error('Timed out waiting for native route and receipt');
      await sleep(250);
    }
    const result = output();
    if (result.status !== 'idle' || !result.answers.length || !result.sourceEvent || result.tasks.length) throw new Error('Source conversation did not finish as a one-off');
    if (scenario.id === 'supplier-gap' && !result.sourceReadCurrentFile) throw new Error('The coordinator did not check the supplier workbook against the Project ledger');
    if (scenario.agent) {
      const [r] = result.accepted;
      const allowed = new Set(['launcher help', 'launcher mandala directory', 'launcher messages ask']);
      if (!result.acceptedCommand || !result.beforeDispatch.includes('launcher messages ask') || result.beforeDispatch.some(c => !allowed.has(c)) || !calls.some(c => c.name === 'message_ask' && c.ok)) throw new Error('First-turn work preceded or omitted the accepted specialist inquiry');
      if (result.accepted.length !== 1 || r.agent !== scenario.agent || r.project !== scenario.project || r.event !== result.sourceEvent || r.sourceConversation !== chat.id || !r.text.includes(scenario.source!)) throw new Error('Incorrect recipient or originating human request');
      if (scenario.id === 'blob') {
        const sourceTrace = store.listEvents(chat.id, 0);
        const firstDispatch = sourceTrace.find(event => {
          const msg = (event.data as { agentMessage?: { id: string; direction: string } }).agentMessage;
          return msg?.id === r.id && msg.direction === 'sent';
        });
        if (!firstDispatch || sourceTrace.some(event => event.id <= firstDispatch.id && JSON.stringify(event.data).includes(scenario.fact!)))
          throw new Error('The private deployment fact was visible in the primary conversation before dispatch');
      }
      if (scenario.id === 'cloud') {
        const [file] = r.forwardedFiles;
        if (r.forwardedFiles.length !== 1 || file.assetId !== result.originalFile?.assetId || file.versionId !== result.originalFile?.versionId) throw new Error('The shared current export version did not reach its recipient');
        if (!r.readCurrentFile) throw new Error('The recipient did not read the shared current export version');
      } else if (r.forwardedFiles.length) throw new Error('An unshared attachment was forwarded');
      if (scenario.id === 'vendor' && !result.sourceReadCurrentFileAfterReply) throw new Error('The source did not read the original private workbook after the specialist replied');
      if (r.state !== 'succeeded' || r.replyState !== 'consumed' || !r.receiptAtSource || !r.reply?.includes(scenario.fact!)) throw new Error('The worker evidence did not return to the original chat');
      const answer = result.answers.at(-1)!.replace(/[\s*`]/g, '');
      if (scenario.id !== 'blob' && !answer.includes(scenario.fact!)) throw new Error('The original chat did not use the specialist evidence');
      if (scenario.id === 'supplier-gap' && !/(缺|未|没有|补|加|增|漏|尚无|少了).{0,60}批次|批次.{0,60}(缺|未|没有|补|加|增|漏|尚无|少了)/.test(answer)) {
        throw new Error('The answer did not identify the missing integration batch in the workbook');
      }
      // The customer-facing draft can omit the internal container name from the specialist's receipt.
      if (scenario.id === 'blob' && (!/共用|共享|同一|统一|集中/.test(answer) || !/前缀/.test(answer) || !/归档订阅.{0,50}(费|成本|账单)|(?:费用|成本|费|账单).{0,50}归档订阅/.test(answer))) {
        throw new Error('The draft did not explain the shared container, subscription prefixes and storage billing');
      }
    } else if (result.accepted.length || result.beforeDispatch.length || (scenario.fact && !result.answers.join('').includes(scenario.fact))) {
      throw new Error('Expected a direct answer without tools or dispatch');
    }
  } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
  finally {
    const result = { ...output(), passed: !error, error, archivedThreads: [] as string[] };
    await manager.close(); store.close();
    try { await archiveThreads(newThreads, home); result.archivedThreads = [...newThreads]; }
    catch (cause) { result.passed = false; result.error = `${result.error ?? ''} Native archive failed: ${String(cause)}`; error = result.error; }
    await writeFile(join(home, 'evidence.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ case: result.case, passed: result.passed, error: error ?? null, models: result.models,
      routes: result.accepted.map(r => [r.agent, r.state, r.replyState]), errors: result.errors }));
  }
  return !error;
}

try { for (const scenario of selected) if (!await run(scenario)) process.exitCode = 1; }
finally { await rm(nativeDb, { recursive: true, force: true }); }
