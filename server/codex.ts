import { codexMailboxErrors, isCodexMailboxErrorCode, type CodexMailboxErrorCode } from '../shared/codex-mailbox-errors';
import type { TurnOptions } from "../shared/chat-input";
import { matchesNativeForkInput, readOnlyContextResume, type ExecutionClient, type RuntimeOptions } from './execution-client';
import { spawn } from "./native-spawn";
import { createHash } from "node:crypto";
import { lstat, mkdtemp } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createRpcClient, RpcResponseError } from "./rpc";
import type { McpServer, ApprovalMode, ModelChoice } from "../shared/types";
import type { RpcClient, RpcMessage } from "./rpc";
import { bindLocalCatalogLauncher, runtimeError, validateRuntimeArgs } from "./runtime";
import {DomainError} from '../shared/workspace-contracts';
import { windowsSystemBinary } from '../cli/windows-system.mjs';
import { codexMailboxSid, ownedPrivatePath } from '../cli/private-path.mjs';

const mailboxError = (code: CodexMailboxErrorCode) => new DomainError(code, 500, codexMailboxErrors[code]);
const helperNonzeroExit = 'helper_nonzero_exit' as const;
type MailboxFailure = DomainError & { mailboxSetupOutcome?: typeof helperNonzeroExit };
export function codexMailboxFailure(code: unknown, outcome?: unknown): MailboxFailure | undefined {
  if (!isCodexMailboxErrorCode(code)) return;
  const error = mailboxError(code);
  return code === 'codex_mailbox_setup_failed' && outcome === helperNonzeroExit
    ? Object.assign(error, { mailboxSetupOutcome: helperNonzeroExit }) : error;
}

let mailboxPreparations = Promise.resolve();
type WorkspaceSandbox = {
  type: 'workspaceWrite';
  writableRoots: string[];
  networkAccess: boolean;
  excludeTmpdirEnvVar: boolean;
  excludeSlashTmp: boolean;
};
type MailboxPreparer = (path: string, sandbox?: WorkspaceSandbox) => Promise<void>;

function prepareWindowsMailbox(rpc: RpcClient, mailboxPath: string, launch: Parameters<typeof spawn>[2],
  profileArgs: string[], workspaceSandbox?: WorkspaceSandbox): Promise<void> {
  // The legacy Codex sandbox registers writable-root SIDs with a shared
  // read/modify/write. Register this root before parallel tools can enter it.
  const preparation = mailboxPreparations.then(async () => {
    const invalidPath = () => mailboxError('codex_mailbox_path_invalid');
    const info = await lstat(mailboxPath).catch(() => { throw invalidPath(); });
    if (!info.isDirectory() || info.isSymbolicLink()) throw invalidPath();
    const env = { ...launch.env };
    const codexHome = env.CODEX_HOME
      ? resolve(String(launch.cwd), env.CODEX_HOME) : join(homedir(), '.codex');
    env.CODEX_HOME = codexHome;
    const scratch = await mkdtemp(join(mailboxPath, '.sandbox-setup-')).catch(() => { throw invalidPath(); });
    let observedHelperNonzeroExit = false;
    const setup = async () => {
      const command = [windowsSystemBinary('cmd.exe'), '/d', '/c', 'exit', '0'];
      if (workspaceSandbox) {
        // Register all roots of the already-authorized workspace policy together.
        // Otherwise two cold commands can race on the project or temp root.
        const warm = (cwd: typeof launch.cwd) => rpc.request('command/exec', {
          command, cwd, sandboxPolicy: workspaceSandbox, timeoutMs: 10000,
        });
        const exitCode = (await warm(launch.cwd))?.exitCode;
        // A command in a subdirectory uses the project's extra-root SID instead
        // of its cwd SID. Register both while preparing the same policy.
        return exitCode === 0 ? (await warm(scratch))?.exitCode : exitCode;
      }
      // Never project a named or read-only profile to a workspace-write policy.
      const name = 'mandala-mailbox-setup-' + createHash('sha256').update(mailboxPath).digest('hex').slice(0, 24);
      const profile = 'permissions.' + name + '={extends=":read-only",filesystem={' + JSON.stringify(mailboxPath) + '="write"}}';
      const child = spawn('codex', ['sandbox', ...profileArgs, '-P', name, '--include-managed-config',
        '-c', profile, '-c', 'windows.sandbox="unelevated"', '-C', scratch, '--', ...command], { ...launch, cwd: scratch, env });
      child.stdout.resume();
      child.stderr.resume();
      return new Promise<number | null>((done, reject) => {
        const timeout = setTimeout(() => child.kill(), 10000);
        child.once('error', reject);
        child.once('close', code => {
          clearTimeout(timeout);
          // An observed status is not a diagnosis of the OS failure. Never inspect
          // or keep helper output, and don't infer a nonzero exit from a signal.
          observedHelperNonzeroExit = typeof code === 'number' && Number.isInteger(code) && code !== 0;
          done(code);
        });
      });
    };
    const setupFailed = () => codexMailboxFailure('codex_mailbox_setup_failed',
      observedHelperNonzeroExit ? helperNonzeroExit : undefined)!;
    if (await setup().catch(() => { throw setupFailed(); }) !== 0) throw setupFailed();
    const unverifiedCapability = () => mailboxError('codex_mailbox_capability_unverified');
    const sid = await codexMailboxSid(join(codexHome, 'cap_sid'), mailboxPath).catch(() => { throw unverifiedCapability(); });
    if (!sid) throw unverifiedCapability();
    if (!ownedPrivatePath(mailboxPath, info, Infinity, sid)) throw mailboxError('codex_mailbox_permissions_unverified');
  });
  mailboxPreparations = preparation.catch(() => {});
  return preparation;
}

const omitPermissionNulls = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.filter(item => item !== null && item !== undefined).map(omitPermissionNulls);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== null && item !== undefined).map(([key, item]) => [key, omitPermissionNulls(item)]));
  return value;
};
export type { ExecutionClient as CodexClient, RuntimeOptions as CodexOptions } from './execution-client';

export async function connectCodex(rpc: RpcClient, cwd?: string, fullAccess = true, onUsageEvent: (event:RpcMessage)=>void = ()=>{},
  prepareMailbox?: MailboxPreparer): Promise<ExecutionClient> {
  let version: string | null = null;
  try {
    const initialized = await rpc.request("initialize", {
      clientInfo: { name: "mandala", title: "Mandala", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    version = initialized.userAgent?.match(/\/(\d+\.\d+\.\d+)/)?.[1] ?? null;
    rpc.notify("initialized");
  } catch (e) {
    await rpc.close();
    throw e;
  }
  let loadedPermissionsSignature:string|undefined,loadedMailboxProfile=false,loadedMailboxPath:string|undefined;
  const authorizedWorkspaceSandbox = (result: { cwd?: string; sandbox?: WorkspaceSandbox }, mailboxPath: string, namedProfile: boolean) => {
    const { sandbox } = result;
    if (!namedProfile && cwd && result.cwd && resolve(result.cwd) === resolve(cwd) &&
        sandbox?.type === 'workspaceWrite' && sandbox.writableRoots?.includes(mailboxPath)) return sandbox;
  };
  const readPermissions = async (mailboxPath?: string, resolveImplicit = false, directory = cwd) => {
    const { config } = await rpc.request("config/read", { ...(directory ? { cwd: directory } : {}) });
    if (!config) throw new Error("Cannot read native permissions");
    const signature=createHash('sha256').update(JSON.stringify({mode:config.sandbox_mode,profile:config.default_permissions,profiles:config.permissions,workspace:config.sandbox_workspace_write,approval:config.approval_policy,reviewer:config.approvals_reviewer,windows:config.windows})).digest('hex');
    const windowsSandbox = config.windows?.sandbox ?? (config.features?.experimental_windows_sandbox || config.features?.enable_experimental_windows_sandbox
      ? (config.features?.elevated_windows_sandbox ? 'elevated' : 'unelevated') : undefined);
    const needsMailboxPreparation = process.platform === 'win32' && windowsSandbox === 'unelevated';
    const named = typeof config.default_permissions === "string" ? config.default_permissions : undefined;
    // An unset sandbox_mode can mean either :workspace or :read-only depending on native
    // directory trust. Resolve the native policy without submitting a model turn.
    // Resume needs the present default too, independently of the old thread's saved permissions.
    let implicitProfile: string | undefined;
    if (resolveImplicit && mailboxPath && !named && !config.sandbox_mode) {
      const probe = await rpc.request("thread/start", { cwd: directory, ephemeral: true });
      try {
        implicitProfile = probe.activePermissionProfile?.id;
        if (!implicitProfile) {
          if (probe.sandbox?.type === "readOnly") implicitProfile = ":read-only";
          else if (probe.sandbox?.type === "workspaceWrite") implicitProfile = ":workspace";
          else throw new Error("Cannot verify the native mailbox permission profile");
        }
      } finally {
        if (probe.thread?.id) await rpc.request("thread/unsubscribe", { threadId: probe.thread.id });
      }
    }
    // Workspace-write already honors the per-invocation runtimeWorkspaceRoots.
    const base = named ?? (config.sandbox_mode === "read-only" ? ":read-only" : implicitProfile);
    if (mailboxPath && base && (named || base !== ":workspace")) {
      const name = "mandala-cli-" + createHash("sha256").update(mailboxPath).digest("hex").slice(0, 24);
      const profiles = omitPermissionNulls(config.permissions) as Record<string, unknown> | undefined;
      // Codex also sends the base sandbox mode to the model service as a workspace
      // requirement. In an implicit read-only directory the raw config value is unset.
      const profileConfig = {
        permissions: { ...profiles, [name]: { extends: base, filesystem: { [mailboxPath]: "write" } } },
        ...(implicitProfile === ":read-only" ? { sandbox_mode: "read-only" } : {}),
      };
      return { selection: { permissions: name }, profileConfig, signature, needsMailboxPreparation };
    }
    return { selection: named !== undefined ? { permissions: named } : { sandbox: config.sandbox_mode ?? "workspace-write" }, profileConfig: undefined, signature, needsMailboxPreparation };
  };
  const terminalThread = (thread: any, threadId: string, status: string) => thread?.id === threadId &&
    thread.status?.type === status && Array.isArray(thread.turns) &&
    thread.turns.every((turn: any) => ['completed', 'failed', 'interrupted'].includes(turn.status));
  const backgroundTerminals = async (threadId: string, cursor?:string, readOnlyResume = false) => {
    try { return await rpc.request('thread/backgroundTerminals/list', { threadId,...(cursor?{cursor}:{}) }); }
    catch (error) {
      // After a process restart this endpoint only knows loaded threads, even
      // when thread/read can still retrieve the completed history from disk.
      if (cursor || !(error instanceof Error) || error.message !== `thread not found: ${threadId}`) throw error;
      const { thread } = await rpc.request('thread/read', { threadId, includeTurns: true });
      if (!terminalThread(thread, threadId, 'notLoaded')) throw error;
      let resumed;
      try {
        ({thread: resumed} = await rpc.request('thread/resume', {threadId}));
      } catch (resumeError) {
        // Generated mailbox profiles belong to the previous process. Only a
        // dedicated inspection with no model turns can use this read-only resume.
        if (!readOnlyResume || !(resumeError instanceof RpcResponseError) || resumeError.code !== -32600 ||
            !/^failed to load configuration: Could not load saved permission profile `mandala-cli-[0-9a-f]{24}`/.test(resumeError.message))
          throw resumeError;
        ({thread: resumed} = await rpc.request('thread/resume', {threadId, permissions: ':read-only', approvalPolicy: 'never'}));
      }
      if (!terminalThread(resumed, threadId, 'idle')) throw error;
      return await rpc.request('thread/backgroundTerminals/list', { threadId });
    }
  };
  const backgroundActive=()=>new DomainError('native_background_active',409,'Background commands are still running. Let them finish, then retry; the current conversation is preserved.');
  const backgroundUnknown=()=>new DomainError('native_background_check_failed',409,'Background command status could not be checked. Retry later; the current conversation is preserved.');
  type BackgroundTerminal={itemId?:string;processId?:string};
  const turnBackground=async(threadId:string,turnId:string)=>{
    const terminals:BackgroundTerminal[]=[],cursors=new Set<string>();
    let cursor:string|undefined;
    for(;;){
      const page=await backgroundTerminals(threadId,cursor);
      if(!Array.isArray(page?.data))throw backgroundUnknown();
      terminals.push(...page.data);
      if(page.nextCursor==null)break;
      if(typeof page.nextCursor!=='string'||!page.nextCursor||cursors.has(page.nextCursor))throw backgroundUnknown();
      cursor=page.nextCursor;cursors.add(page.nextCursor);
    }
    const owned:string[]=[];
    if(!terminals.length)return {busy:false,owned};
    const {thread}=await rpc.request('thread/read',{threadId,includeTurns:true});
    if(thread?.id!==threadId||!Array.isArray(thread.turns))throw backgroundUnknown();
    const target=thread.turns.filter((turn:{id:string})=>turn?.id===turnId);
    if(target.length!==1)throw backgroundUnknown();
    const canTerminate=['interrupted','failed','completed'].includes(target[0].status);
    const commands:{turnId:string;itemId:string;processId?:string}[]=[];
    for(const turn of thread.turns){
      if(typeof turn?.id!=='string'||!Array.isArray(turn.items))throw backgroundUnknown();
      for(const item of turn.items)if(item?.type==='commandExecution'&&typeof item.id==='string')
        commands.push({turnId:turn.id,itemId:item.id,processId:item.processId});
    }
    // Native lists identify processes by command item. Read all pages first so a
    // shared process, an uncertain owner, or an ambiguous item can never be killed.
    let busy=false;
    const completeProcessIds=terminals.every(t=>typeof t?.processId==='string'&&t.processId.length>0);
    for(const terminal of terminals){
      const itemId=terminal?.itemId,processId=terminal?.processId;
      const items=commands.filter(c=>c.itemId===itemId),process=processId?commands.filter(c=>c.processId===processId):[];
      if(items.length&&items.every(c=>c.turnId!==turnId)&&process.every(c=>c.turnId!==turnId))continue;
      busy=true;
      if(canTerminate&&completeProcessIds&&processId&&items.length===1&&items[0].turnId===turnId&&
        (!items[0].processId||items[0].processId===processId)&&process.every(c=>c.turnId===turnId)&&
        terminals.filter(t=>t?.itemId===itemId||t?.processId===processId).length===1)owned.push(processId);
    }
    return {busy,owned};
  };
  return {
    async inspectContext(threadId, mode){
      const terminals=await backgroundTerminals(threadId, undefined, mode === readOnlyContextResume);
      const {thread}=await rpc.request('thread/read',{threadId,includeTurns:true});
      return {settled:thread?.id===threadId&&['idle','notLoaded'].includes(thread.status?.type)&&Array.isArray(thread.turns)&&thread.turns.every((turn:any)=>['completed','failed','interrupted'].includes(turn.status))&&Array.isArray(terminals?.data)&&terminals.data.length===0&&!terminals.nextCursor,
        completedCompactions:(thread?.turns??[]).filter((turn:any)=>turn.status==='completed'&&turn.items?.some((item:any)=>item.type==='contextCompaction')).map((turn:any)=>turn.id)};
    },
    async compactThread(threadId){await rpc.request('thread/compact/start',{threadId});return 'started';},
    async requiresRuntimeReload(mailboxPath){
      if(fullAccess)return false;
      // Loaded native threads retain their original invocation roots even after resume.
      try{const next=await readPermissions(mailboxPath);return mailboxPath!==loadedMailboxPath||loadedMailboxProfile||!!next.profileConfig||next.signature!==loadedPermissionsSignature;}
      catch{throw new DomainError('native_background_check_failed',409,'Native permissions could not be checked. Retry later; the current conversation is preserved.');}
    },
    async assertReloadable(threadId,nativeTurnId){
      let busy:boolean;
      try{
        if(nativeTurnId)busy=(await turnBackground(threadId,nativeTurnId)).busy;
        else{
          const terminals=await backgroundTerminals(threadId);
          if(!Array.isArray(terminals?.data))throw backgroundUnknown();
          busy=terminals.data.length>0||Boolean(terminals.nextCursor);
        }
      }catch{throw backgroundUnknown();}
      if(busy)throw backgroundActive();
    },
    async releaseTurnBackground(threadId,turnId){
      let state;
      try{
        state=await turnBackground(threadId,turnId);
        // Re-read after every acknowledged termination. A different turn may
        // have acquired a command since the previous native response.
        const attempted=new Set<string>();
        for(;;){
          const processId=state.owned.find(id=>!attempted.has(id));
          if(!processId)break;
          attempted.add(processId);
          const result=await rpc.request('thread/backgroundTerminals/terminate',{threadId,processId});
          if(result?.terminated!==true)throw backgroundUnknown();
          state=await turnBackground(threadId,turnId);
        }
      }catch{throw backgroundUnknown();}
      if(state.busy)throw backgroundActive();
    },
    async inspectInvocation(identity) {
      try {
        const result = await rpc.request("thread/read", {threadId:identity.nativeSessionId,includeTurns:true});
        if (result.thread?.id !== identity.nativeSessionId) return "unknown";
        const turn = result.thread.turns?.find((turn: {id:string}) => turn.id === identity.nativeTurnId);
        return turn?.status === "completed" ? "succeeded" : ["failed","interrupted"].includes(turn?.status) ? "failed" : "unknown";
      } catch { return "unknown"; }
    },
    async getStatus(explain=false) {
      const result = await rpc.request("account/read", { refreshToken: false });
      if (typeof result.requiresOpenaiAuth !== "boolean")
        throw new Error("Invalid native account status");
      return {
        status:
          result.requiresOpenaiAuth && !result.account
            ? "login-required"
            : "ready",
        version,
        ...(explain?{nativeAccountPresent:!!result.account&&typeof result.account==='object'}:{}),
      };
    },
    async getContextWindow(model) {
      const {config}=await rpc.request('config/read',cwd?{cwd}:{});
      if(model && model!==config?.model)return undefined;
      const limit=config?.model_context_window;
      return Number.isSafeInteger(limit)&&limit>0 ? limit : undefined;
    },
    async listModels() {
      const models: ModelChoice[] = [];
      const config = (await rpc.request("config/read", { ...(cwd ? { cwd } : {}) }).catch(() => ({}))).config;
      let cursor: string | null = null;
      do {
        const result = await rpc.request("model/list", { cursor, limit: 100 });
        models.push(
          ...result.data
            .filter((m: any) => !m.hidden)
            .map((m: any) => ({ id: m.model, label: m.displayName, ...(typeof m.description === "string" && m.description ? { description: m.description } : {}),
              ...(config?.model || m.isDefault !== undefined ? { isDefault: config?.model ? m.model === config.model : m.isDefault } : {}),
              ...(m.defaultReasoningEffort ? { defaultReasoningEffort: (config?.model ? config.model === m.model : m.isDefault) ? config?.model_reasoning_effort ?? m.defaultReasoningEffort : m.defaultReasoningEffort } : {}),
              ...(m.supportedReasoningEfforts ? { supportedReasoningEfforts: m.supportedReasoningEfforts.map((item: any) => item.reasoningEffort) } : {}),
            })),
        );
        cursor = result.nextCursor;
      } while (cursor);
      if (config?.model && !models.some(item => item.id === config.model))
        models.push({ id: config.model, label: config.model, isDefault: true,
          ...(config.model_reasoning_effort ? { defaultReasoningEffort: config.model_reasoning_effort } : {}) });
      return models;
    },
    async startThread({ cwd, instructions, model, mcp, ephemeral, safeSystem, runtimeWorkspaceRoots, runtimeMailboxPath }) {
      const permissions = !fullAccess && !safeSystem && runtimeMailboxPath ? await readPermissions(runtimeMailboxPath,true,cwd) : undefined;
      const result = await rpc.request("thread/start", {
          cwd,
          developerInstructions: instructions,
          ...(runtimeWorkspaceRoots?{runtimeWorkspaceRoots}:{}),
          ...(model ? { model } : {}),
          config: { mcp_servers: { ...codexMcp(mcp ?? []), mandala_tasks: { command: process.execPath, args: ['--version'], enabled: false }, openmana_tasks: { command: process.execPath, args: ['--version'], enabled: false } }, ...permissions?.profileConfig },
          ephemeral: ephemeral ?? false,
          ...(fullAccess ? { sandbox: "danger-full-access" } : {}),
          ...(permissions?.profileConfig ? permissions.selection : {}),
          ...(safeSystem ? { sandbox: "read-only", approvalPolicy: "never" } : {}),
        });
      if (permissions?.needsMailboxPreparation && runtimeMailboxPath)
        await prepareMailbox?.(runtimeMailboxPath, authorizedWorkspaceSandbox(result, runtimeMailboxPath, !!permissions.profileConfig));
      if(permissions){loadedPermissionsSignature=permissions.signature;loadedMailboxProfile=!!permissions.profileConfig;loadedMailboxPath=runtimeMailboxPath;}
      onUsageEvent({method:'mandala/usageBaseline',params:{threadId:result.thread.id,fresh:true,model:result.model??model}});
      return result.thread.id;
    },
    async resumeThread(threadId, mcp, instructions, model, runtimeWorkspaceRoots, runtimeMailboxPath) {
      const permissions = fullAccess ? { selection: { sandbox: "danger-full-access" }, profileConfig: undefined, signature:undefined, needsMailboxPreparation: false } : await readPermissions(runtimeMailboxPath,true);
      // Restored tokenUsage notifications can arrive before the resume reply.
      onUsageEvent({method:'mandala/usageBaseline',params:{threadId,fresh:false,model}});
      let result: Awaited<ReturnType<RpcClient["request"]>>;
      try {
        result = await rpc.request("thread/resume", {
          ...permissions.selection,
          threadId,
          ...(runtimeWorkspaceRoots ? { runtimeWorkspaceRoots } : {}),
          ...(model ? { model } : {}),
          ...(instructions !== undefined ? { developerInstructions: instructions } : {}),
          config: { mcp_servers: { ...codexMcp(mcp ?? []), mandala_tasks: { command: process.execPath, args: ['--version'], enabled: false }, openmana_tasks: { command: process.execPath, args: ['--version'], enabled: false } }, ...permissions.profileConfig },
        });
      } catch (error) {
        if (error instanceof RpcResponseError && error.code === -32600 &&
            error.message === `thread ${threadId} already has an active writer`)
          throw new DomainError("native_thread_busy", 409, "Codex conversation is open in another client");
        throw error;
      }
      if (permissions.needsMailboxPreparation && runtimeMailboxPath)
        await prepareMailbox?.(runtimeMailboxPath, authorizedWorkspaceSandbox(result, runtimeMailboxPath, !!permissions.profileConfig));
      // Codex 0.160 accepts resume overrides but ignores them on loaded threads.
      if(instructions!==undefined)await rpc.request('thread/inject_items',{threadId,items:[{type:'message',role:'developer',content:[{type:'input_text',text:'Current Mandala runtime instructions replace earlier Mandala invocation instructions. Earlier CLI launchers have expired.\n\n'+instructions}]}]});
      loadedPermissionsSignature=permissions.signature;loadedMailboxProfile=!!permissions.profileConfig;loadedMailboxPath=runtimeMailboxPath;
      if(result.model)onUsageEvent({method:'mandala/usageModel',params:{threadId,model:result.model}});
    },
    async nameEmptyThread(threadId, name) {
      // Naming materializes the rollout without introducing a model-visible item.
      await rpc.request('thread/name/set', { threadId, name });
    },
    async readEmptyNamedThread(threadId, name) {
      const { thread } = await rpc.request('thread/read', { threadId, includeTurns: true });
      return thread?.id === threadId && thread.name === name && thread.ephemeral === false &&
        ['notLoaded', 'idle'].includes(thread.status?.type) && Array.isArray(thread.turns) && thread.turns.length === 0;
    },
    async forkThread(threadId, userInputs, beforeIndex, model) {
      const readMessages = (thread: any) => (thread.turns ?? []).flatMap((turn: any) =>
        (turn.items ?? []).filter((item: any) => item.type === "userMessage")
          .map((item: any) => ({ turnId: turn.id, text: item.content
            .filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n") })));
      const originalThread = (await rpc.request("thread/read", { threadId, includeTurns: true })).thread;
      const original = readMessages(originalThread);
      if (beforeIndex < 0 || beforeIndex > userInputs.length || original.length !== userInputs.length ||
          original.some((message: any, index: number) => !matchesNativeForkInput(message.text, userInputs[index])))
        throw new Error("Native message history does not match; branching unavailable");
      const result = await rpc.request("thread/fork", {
        threadId, ...(beforeIndex < original.length ? { beforeTurnId: original[beforeIndex].turnId } : {}), deferGoalContinuation: true,
        ...(model ? { model } : {}),
      });
      const forkId = result.thread?.id;
      if (!forkId || forkId === threadId) throw new Error("Native branch did not create a new conversation");
      onUsageEvent({method:'mandala/usageBaseline',params:{threadId:forkId,fresh:false,model:result.model??model}});
      const forkThread = (await rpc.request("thread/read", { threadId: forkId, includeTurns: true })).thread;
      const prefix = readMessages(forkThread);
      if (prefix.length !== beforeIndex || prefix.some((message: any, index: number) => message.text !== original[index].text))
        throw new Error("Native branch prefix could not be verified");
      const boundary = beforeIndex < original.length ? originalThread.turns.findIndex((turn: any) => turn.id === original[beforeIndex].turnId) : originalThread.turns.length;
      const messages = (turns: any[]) => turns.flatMap(turn => (turn.items ?? []).filter((item: any) => ["userMessage", "agentMessage"].includes(item.type))
        .map((item: any) => ({type: item.type, content: item.content, text: item.text})));
      if (JSON.stringify(messages(originalThread.turns.slice(0, boundary))) !== JSON.stringify(messages(forkThread.turns ?? [])))
        throw new Error("Native branch prefix could not be verified");
      return forkId;
    },
    async setSkillRoots(roots) {
      await rpc.request("skills/extraRoots/set", { extraRoots: roots });
    },
    async listMcpStatus(threadId) {
      const status: Record<string, string | null> = {};
      let cursor: string | null = null;
      do {
        const result = await rpc.request("mcpServerStatus/list", {
          threadId, cursor, limit: 100, detail: "toolsAndAuthOnly",
        });
        for (const item of result.data ?? []) status[item.name] = item.runtimeStatus ?? null;
        cursor = result.nextCursor ?? null;
      } while (cursor);
      return status;
    },
    async listSkills(cwd) {
      const result = await rpc.request("skills/list", { cwds: [cwd], forceReload: true });
      return (result.data ?? []).flatMap((entry: any) =>
        (entry.skills ?? []).map((skill: any) => ({ name: skill.name, path: skill.path })),
      );
    },
    async startTurn(threadId, text, approvalMode, runtimeWorkspaceRoots, options = {}) {
      if(options.model)onUsageEvent({method:'mandala/usageModel',params:{threadId,model:options.model}});
      let policy: unknown;
      if (approvalMode === "auto") policy = "never";
      else if (approvalMode === "default" || approvalMode === "strict") {
        const config = (await rpc.request("config/read", { ...(cwd ? { cwd } : {}) })).config;
        if (!config) throw new Error("Cannot read native approval policy; default mode was not applied");
        // Codex 0.154.0 thread/start resolves an unset policy to on-request.
        policy = approvalMode === "strict" ? "untrusted" : config.approval_policy ?? "on-request";
        if (!["untrusted", "on-request", "never"].includes(policy as string) &&
            !(policy && typeof policy === "object" && "granular" in policy))
          throw new Error("Cannot read native approval policy; default mode was not applied");
      }
      return (
        await rpc.request("turn/start", {
          threadId,
          input: [{ type: "text", text, text_elements: [] }, ...(options.images ?? []).map(image => ({ type: "localImage", path: image.path }))],
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort ? { effort: options.effort } : {}),
          ...(runtimeWorkspaceRoots?{runtimeWorkspaceRoots}:{}),
          ...(policy !== undefined ? { approvalPolicy: policy } : {}),
        })
      ).turn.id;
    },
    async steerTurn(threadId, expectedTurnId, text, clientUserMessageId) {
      try {
        const result = await rpc.request("turn/steer", {
          threadId, expectedTurnId, clientUserMessageId, input: [{ type: "text", text, text_elements: [] }],
        });
        if (result?.turnId !== expectedTurnId) throw new Error("Codex did not confirm the question reply");
        return true;
      } catch (error) {
        if (error instanceof RpcResponseError && (error.code === -32601 || error.code === -32600 &&
          (["no active turn to steer", "cannot steer a review turn", "cannot steer a compact turn"].includes(error.message) ||
            error.message.startsWith(`expected active turn id \`${expectedTurnId}\` but found `)))) return false;
        throw error;
      }
    },
    async interrupt(threadId, turnId) {
      await rpc.request("turn/interrupt", { threadId, turnId });
    },
    replyApproval: (id, result) => rpc.reply(id, result),
    close: () => rpc.close(),
  };
}
function codexMcp(servers: McpServer[]) {
  const env = (references: Record<string, string>) => Object.fromEntries(
    Object.entries(references).map(([key, ref]) => {
      const name = ref.slice(2, -1);
      if (process.env[name] === undefined) throw new Error(`Missing environment variable: ${name}`);
      return [key, process.env[name]];
    }),
  );
  return Object.fromEntries(servers.map((server) => [server.name,
    server.transport === "stdio"
      ? { command: server.command, args: server.args ?? [],
          env: env(server.env ?? {}) }
      : { url: server.url },
  ]));
}
export async function startCodex(options: RuntimeOptions): Promise<ExecutionClient> {
  const extraArgs = options.extraArgs ?? [];
  validateRuntimeArgs("codex", extraArgs);
  const profileArgs: string[] = [], serverArgs: string[] = [];
  for (let index = 0; index < extraArgs.length; index++) {
    const argument = extraArgs[index];
    if (argument === "--profile" || argument === "-p") profileArgs.push(argument, extraArgs[++index]);
    else if (argument.startsWith("--profile=") || argument.startsWith("-p") && !argument.startsWith("--"))
      profileArgs.push(argument);
    else serverArgs.push(argument);
  }
  const launch = {
    cwd: options.cwd,
    stdio: "pipe" as const,
    shell: false,
    signal: options.signal,
    env: { ...process.env, ...options.env },
    catalogRuntime: options[bindLocalCatalogLauncher] ? 'codex' as const : undefined,
    refreshWindowsPath: !Object.keys(options.env ?? {}).some(key => key.toUpperCase() === 'PATH'),
  };
  const child = spawn("codex", [...profileArgs, "app-server", "--stdio", ...serverArgs], launch);
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-8192); });
  try {
    const rpc = createRpcClient(child, {
        onNotification: options.onEvent,
        onRequest: options.onApproval,
        onExit: (reason) => options.onExit(runtimeError(reason, stderr, options.env)),
    });
    return await connectCodex(rpc, options.cwd, options.fullAccess, options.onEvent,
      (mailbox, workspaceSandbox) => prepareWindowsMailbox(rpc, mailbox, launch, profileArgs, workspaceSandbox),
    );
  } catch (error) {
    throw new Error(runtimeError((error as Error).message, stderr, options.env));
  }
}
