import { expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { createRpcClient, RpcResponseError, type RpcMessage } from "../server/rpc";
import { connectCodex, startCodex } from "../server/codex";
import { readOnlyContextResume } from "../server/execution-client";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn as spawnNative } from "../server/native-spawn";
vi.mock("../server/native-spawn", () => ({
  spawn: vi.fn(() => { throw new Error("Test blocked an unexpected native CLI spawn"); }),
}));
it("passes_agent_instructions_and_parses_native_ids_and_models", async () => {
  let start!: RpcMessage;
  const rpc = createRpcClient(
    spawn(process.execPath, ["tests/fixtures/fake-cli.mjs"], { stdio: "pipe" }),
    {
      onNotification: (m) => {
        start = m;
      },
    },
  );
  const cli = await connectCodex(rpc);
  try {
    expect(await cli.listModels()).toEqual([
      { id: "model-fixture", label: "Fixture" },
    ]);
    expect(
      await cli.startThread({
        cwd: "/tmp",
        instructions: "Review changes carefully.",
        model: "model-fixture",
      }),
    ).toBe("native-1");
    expect(start.params).toMatchObject({
      developerInstructions: "Review changes carefully.",
      cwd: "/tmp",
      model: "model-fixture",
    });
    expect(await cli.startTurn("native-1", "hello")).toBe("turn-1");
    await cli.resumeThread("native-1");
  } finally {
    cli.close();
  }
});
it("classifies a definite Codex resume writer conflict without exposing the native ID", async () => {
  const cli = await connectCodex(createRpcClient(
    spawn(process.execPath, ["tests/fixtures/fake-cli.mjs", "--resume-conflict"], { stdio: "pipe" }), {},
  ));
  try {
    await expect(cli.resumeThread("native-owned-elsewhere")).rejects.toMatchObject({
      code: "native_thread_busy", status: 409,
      message: "Codex conversation is open in another client",
    });
  } finally { await cli.close(); }
});

it("does not classify a rejection against another thread as a writer conflict for this one", async () => {
  const cli = await connectCodex({
    async request(method) {
      if (method === "initialize") return { userAgent: "codex/0.170.0" };
      if (method === "thread/resume") throw new Error("thread different-id already has an active writer");
      throw new Error("Unexpected request");
    }, notify() {}, reply() {}, close() {},
  });
  await expect(cli.resumeThread("expected-id")).rejects.toThrow("thread different-id already has an active writer");
});
it("reports_native_login_requirement_without_exposing_account_identity", async () => {
  const cli = await connectCodex(
    createRpcClient(
      spawn(process.execPath, ["tests/fixtures/fake-cli.mjs"], {
        stdio: "pipe",
      }),
      {},
    ),
  );
  try {
    expect(await cli.getStatus()).toEqual({
      status: "ready",
      version: "0.154.0",
    });
  } finally {
    cli.close();
  }
});
it.each([
  ["--logged-out", "login-required"],
  ["--custom-provider", "ready"],
])("respects native authentication requirements %s", async (flag, status) => {
  const cli = await connectCodex(
    createRpcClient(
      spawn(process.execPath, ["tests/fixtures/fake-cli.mjs", flag], {
        stdio: "pipe",
      }),
      {},
    ),
  );
  try {
    expect(await cli.getStatus()).toEqual({ status, version: "0.154.0" });
    expect(await cli.getStatus(true)).toEqual({ status, version:"0.154.0", nativeAccountPresent:false });
  } finally {
    cli.close();
  }
});
it.each([
  { profile: ["--profile", "personal"], inheritPath: false },
  { profile: ["--profile=personal"], inheritPath: false },
  { profile: ["-p", "personal"], inheritPath: false },
  { profile: ["--profile", "personal"], inheritPath: true },
])("starts Codex with its native profile before the app-server subcommand", async ({ profile, inheritPath }) => {
  const dir = await mkdtemp(join(tmpdir(), "mana-codex-runtime-"));
  const fixture = join(dir, "codex-launch.mjs");
  const capture = join(dir, "launch.json");
  const fake = pathToFileURL(resolve("tests/fixtures/fake-cli.mjs")).href;
  const native = vi.mocked(spawnNative);
  native.mockClear();
  let client;
  try {
    await writeFile(fixture, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args: process.argv.slice(2), value: process.env.MANA_RUNTIME_TEST, inherited: process.env.PATH }));
await import(${JSON.stringify(fake)});
`);
    native.mockImplementationOnce((command, args, launch) => {
      expect(command).toBe("codex");
      expect(launch).toMatchObject({ cwd: dir, stdio: "pipe", shell: false, refreshWindowsPath: inheritPath });
      // Exercise the real process pipes and RPC, but never resolve a vendor executable.
      return spawn(process.execPath, [fixture, ...args], { cwd: launch.cwd, env: launch.env, stdio: "pipe" });
    });
    client = await startCodex({ cwd: dir, extraArgs: ["--strict-config", ...profile], env: { ...(!inheritPath && { PATH: dir }), MANA_RUNTIME_TEST: "resolved-value" },
      onEvent() {}, onApproval() {}, onExit() {} });
    const launch = JSON.parse(await readFile(capture, "utf8"));
    expect(native).toHaveBeenCalledTimes(1);
    expect(launch.args).toEqual([...profile, "app-server", "--stdio", "--strict-config"]);
    expect(launch.value).toBe("resolved-value");
    expect(launch.inherited).toBe(inheritPath ? process.env.PATH : dir);
  } finally {
    await client?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
it("keeps system threads read-only while ordinary threads default to full access", async () => {
  const starts: RpcMessage[] = [];
  const cli = await connectCodex(createRpcClient(
    spawn(process.execPath, ["tests/fixtures/fake-cli.mjs"], { stdio: "pipe" }),
    { onNotification: (message) => { if (message.method === "fixture/start") starts.push(message); } },
  ));
  try {
    await cli.startThread({ cwd: "/tmp", instructions: "Generate a title.", ephemeral: true, safeSystem: true });
    expect(starts[0].params).toMatchObject({ ephemeral: true, sandbox: "read-only", approvalPolicy: "never" });
    await cli.startThread({ cwd: "/tmp", instructions: "Ordinary chat." });
    expect(starts[1].params.ephemeral).toBe(false);
    expect(starts[1].params.sandbox).toBe("danger-full-access");
    expect(starts[1].params).not.toHaveProperty("approvalPolicy");
  } finally { cli.close(); }
});

it("forks before the exact native turn and verifies the retained prefix", async () => {
  const calls: { method: string; params: any }[] = [];
  const turns = ["first", "second", "third"].map((text, index) => ({ id: `turn-${index}`,
    items: [{ type: "userMessage", content: [{ type: "text", text }] }] }));
  const cli = await connectCodex({
    async request(method, params: any) {
      calls.push({ method, params });
      if (method === "initialize") return { userAgent: "codex/0.154.0" };
      if (method === "thread/read") return { thread: { turns: params.threadId === "original" ? turns : turns.slice(0, 1) } };
      if (method === "thread/fork") return { thread: { id: "forked" } };
      if (method === "config/read") return {config:{}};
      if (method === "thread/resume" || method === "thread/inject_items") return {};
      throw new Error("Unexpected request");
    }, notify() {}, reply() {}, close() {},
  });
  expect(await cli.forkThread!("original", ["first", "second", "third"], 1)).toBe("forked");
  expect(calls.find(call => call.method === "thread/fork")?.params)
    .toEqual({ threadId: "original", beforeTurnId: "turn-1", deferGoalContinuation: true });
  await expect(cli.forkThread!("original", ["different", "second", "third"], 1)).rejects.toThrow("Native message history does not match");
  expect(calls.filter(call => call.method === "thread/fork")).toHaveLength(1);
  await cli.forkThread!("original", ["first", "second", "third"], 1, "selected-model");
  expect(calls.filter(call => call.method === "thread/fork").at(-1)?.params.model).toBe("selected-model");
  await cli.resumeThread("forked", [], "Instructions", "selected-model");
  expect(calls.find(call => call.method === "thread/resume")?.params.model).toBe("selected-model");
});

it("does not accept a native fork that silently retains the edited turn", async () => {
  const turns = [{ id: "turn-1", items: [{ type: "userMessage", content: [{ type: "text", text: "old text" }] }] }];
  const cli = await connectCodex({
    async request(method) {
      if (method === "initialize") return {};
      if (method === "thread/read") return { thread: { turns } };
      if (method === "thread/fork") return { thread: { id: "new-thread" } };
      throw new Error("Unexpected request");
    }, notify() {}, reply() {}, close() {},
  });
  await expect(cli.forkThread!("original", ["old text"], 0)).rejects.toThrow("Native branch prefix could not be verified");
});

it.each([1, 2])("forks through %s completed replies and verifies assistant content", async count => {
  const turns = ["one", "two"].map((text, index) => ({id:`t-${index}`, items:[
    {type:"userMessage", content:[{type:"text", text}]}, {type:"agentMessage", text:`answer ${text}`},
  ]}));
  let params: any, corrupt = false;
  const client = await connectCodex({
    async request(method, p: any) {
      if (method === "initialize") return {};
      if (method === "thread/fork") {params = p; return {thread:{id:"fork"}};}
      if (method === "thread/read") return {thread:{turns:p.threadId === "source" ? turns : turns.slice(0,count).map(turn => ({...turn, items:corrupt ? turn.items.filter(item => item.type === "userMessage") : turn.items}))}};
      throw Error("unexpected request");
    }, notify(){}, reply(){}, close(){},
  });
  expect(await client.forkThread!("source", ["one","two"], count)).toBe("fork");
  if (count === 2) expect(params).not.toHaveProperty("beforeTurnId");
  else expect(params.beforeTurnId).toBe("t-1");
  corrupt = true;
  await expect(client.forkThread!("source", ["one","two"], count)).rejects.toThrow("Native branch prefix could not be verified");
});
it('inspects exact native turn terminal only; other sessions, missing turns and inProgress remain unknown',async()=>{
 let response:any={thread:{id:'session',turns:[{id:'other',status:'completed'},{id:'turn',status:'inProgress'}]}};
 const calls:{method:string;params:unknown}[]=[];
 const cli=await connectCodex({request:async(method:string,params:unknown)=>{calls.push({method,params});return method==='initialize'?{userAgent:'fixture/0.160.0'}:response;},notify(){},close(){}} as any);
 const identity={runId:'run',hostId:'local',nativeSessionId:'session',nativeTurnId:'turn'};
 expect(await cli.inspectInvocation!(identity)).toBe('unknown');response.thread.turns[1].status='completed';expect(await cli.inspectInvocation!(identity)).toBe('succeeded');
 response.thread.turns[1].status='failed';expect(await cli.inspectInvocation!(identity)).toBe('failed');
 expect(await cli.inspectInvocation!({...identity,nativeTurnId:'missing'})).toBe('unknown');response.thread.id='wrong-session';expect(await cli.inspectInvocation!(identity)).toBe('unknown');
 expect(calls.filter(c=>c.method!=='initialize').every(c=>c.method==='thread/read'&&JSON.stringify(c.params)===JSON.stringify({threadId:'session',includeTurns:true}))).toBe(true);
});

it('passes trusted per-attempt output roots without replacing native permission policy',async()=>{
 const requests:RpcMessage[]=[];
 const rpc={request:async(method:string,params:any)=>{requests.push({method,params});return method==='initialize'?{userAgent:'codex/0.160.0'}:method==='thread/start'?{thread:{id:'root-thread'}}:{turn:{id:'root-turn'}};},notify(){},reply(){},close(){}};
 const client=await connectCodex(rpc as any,'/selected');
 await client.startThread({cwd:'/selected',instructions:'',runtimeWorkspaceRoots:['/selected','/managed/output']} as any);
 await (client.startTurn as any)('root-thread','write actual output',undefined,['/selected','/managed/output']);
 expect(requests.find(r=>r.method==='thread/start')?.params).toMatchObject({runtimeWorkspaceRoots:['/selected','/managed/output']});
 expect(requests.find(r=>r.method==='turn/start')?.params).toMatchObject({runtimeWorkspaceRoots:['/selected','/managed/output']});
 expect(requests.find(r=>r.method==='turn/start')?.params).not.toHaveProperty('sandboxPolicy');
});

it("waits for native cleanup before rejecting failed initialization", async () => {
  let release!:()=>void, closing!:()=>void;
  const cleanup = new Promise<void>(resolve=>release=resolve), started = new Promise<void>(resolve=>closing=resolve);
  let rejected=false, cleaned=false;
  const connecting=connectCodex({request:async()=>{throw new Error('synthetic initialization rejected');},notify(){},reply(){},close:async()=>{closing();await cleanup;cleaned=true;}}).catch(error=>{rejected=true;return error.message;});
  await started;await Promise.resolve();const rejectedBeforeCleanup=rejected;release();
  expect(await connecting).toBe('synthetic initialization rejected');expect(rejectedBeforeCleanup).toBe(false);expect(cleaned).toBe(true);
});

it('applies explicit full access to new and resumed Agent threads while keeping system threads read-only',async()=>{
 const calls:RpcMessage[]=[];
 const rpc={request:async(method:string,params:any)=>{calls.push({method,params});return method==='initialize'?{}:{thread:{id:'thread'}};},notify(){},reply(){},close(){}};
 const cli=await (connectCodex as any)(rpc,'/workspace',true);
 await cli.startThread({cwd:'/workspace',instructions:''});await cli.resumeThread('thread');
 expect(calls.find(c=>c.method==='thread/start')?.params.sandbox).toBe('danger-full-access');
 expect(calls.find(c=>c.method==='thread/resume')?.params.sandbox).toBe('danger-full-access');
 await cli.startThread({cwd:'/workspace',instructions:'',safeSystem:true});
 expect(calls.filter(c=>c.method==='thread/start').at(-1)?.params.sandbox).toBe('read-only');
});

it.each([{sandbox_mode:'read-only'}, {default_permissions:'restricted-agent'}, {}])('restores current native permissions on resume when full access is disabled: %j',async(config)=>{
 const calls:RpcMessage[]=[];
 const rpc={request:async(method:string,params:any)=>{calls.push({method,params});return method==='initialize'?{}:method==='config/read'?{config}:{};},notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace',false);await cli.resumeThread('previous-full-access-thread');
 const params=calls.find(c=>c.method==='thread/resume')?.params;
 if('default_permissions' in config)expect(params.permissions).toBe('restricted-agent');
 else expect(params.sandbox).toBe('sandbox_mode' in config?'read-only':'workspace-write');
});

it.each(['readOnly','workspaceWrite'] as const)('binds only the mailbox over the native implicit %s policy for new and resumed threads',async nativeType=>{
 const calls:RpcMessage[]=[];
 const rpc={request:async(method:string,params:any)=>{
  calls.push({method,params});
  if(method==='config/read')return {config:{sandbox_mode:null,default_permissions:null}};
  if(method==='thread/start'&&params.ephemeral)return {thread:{id:'policy-probe'},activePermissionProfile:{id:nativeType==='readOnly'?':read-only':':workspace',extends:null},sandbox:{type:nativeType}};
  return {thread:{id:'work'}};
 },notify(){},reply(){},close(){}};
 const client=await connectCodex(rpc,'/project',false);
 await client.startThread({cwd:'/project',instructions:'Current brief',runtimeWorkspaceRoots:['/project','/m1'],runtimeMailboxPath:'/m1'});
 await client.resumeThread('work',[],'Follow-up',undefined,['/project','/m2'],'/m2');
 for(const op of ['thread/start','thread/resume']){
  const request=calls.find(c=>c.method===op&&c.params.developerInstructions)!.params,mailbox=op==='thread/start'?'/m1':'/m2';
  if(nativeType==='readOnly'){
   expect(request.config.permissions?.[request.permissions]).toEqual({extends:':read-only',filesystem:{[mailbox]:'write'}});
   expect(request.config.sandbox_mode).toBe('read-only');
   expect(request).not.toHaveProperty('sandbox');
  }else{
   expect(request.config).not.toHaveProperty('permissions');
   expect(request.config).not.toHaveProperty('sandbox_mode');
   expect(request.runtimeWorkspaceRoots).toContain(mailbox);
   if(op==='thread/resume')expect(request.sandbox).toBe('workspace-write');
  }
 }
 const probes=calls.filter(c=>c.method==='thread/start'&&c.params.ephemeral);
 expect(probes.map(c=>c.params.cwd)).toEqual(['/project','/project']);
 expect(calls.filter(c=>c.method==='thread/unsubscribe')).toHaveLength(probes.length);
 expect(calls.some(c=>c.method==='turn/start')).toBe(false);
});

it('refreshes constrained invocation roots on native resume without enabling network or full access',async()=>{
 const calls:RpcMessage[]=[];
 const config={sandbox_mode:'workspace-write',sandbox_workspace_write:{network_access:false}};
 const rpc={request:async(method:string,params:any)=>{calls.push({method,params});return method==='initialize'?{}:method==='config/read'?{config}:method==='thread/start'?{thread:{id:'thread'}}:{};},notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace',false);
 await cli.startThread({cwd:'/workspace',instructions:'',runtimeWorkspaceRoots:['/workspace','/private/first/mailbox'],runtimeMailboxPath:'/private/first/mailbox'});
 await cli.resumeThread('thread',[], 'New command',undefined,['/workspace','/private/second/mailbox'],'/private/second/mailbox');
 const start=calls.find(c=>c.method==='thread/start')!.params, resume=calls.find(c=>c.method==='thread/resume')!.params;
 expect(start.runtimeWorkspaceRoots).toEqual(['/workspace','/private/first/mailbox']);
 expect(start).not.toHaveProperty('sandbox');
 expect(resume).toMatchObject({sandbox:'workspace-write',runtimeWorkspaceRoots:['/workspace','/private/second/mailbox']});
 expect(resume).not.toHaveProperty('sandboxPolicy');
 expect(resume.config).not.toHaveProperty('sandbox_workspace_write');
 expect(config.sandbox_workspace_write.network_access).toBe(false);
 expect(await cli.requiresRuntimeReload!('/private/second/mailbox')).toBe(false);
 expect(await cli.requiresRuntimeReload!('/private/third/mailbox')).toBe(true);
});

it.each([{fullAccess:true,safeSystem:false},{fullAccess:false,safeSystem:true}])('does not derive IPC permissions for full-access or safe system threads: %j',async({fullAccess,safeSystem})=>{
 let start!:RpcMessage;
 const rpc={request:async(method:string,params:any)=>{if(method==='config/read')throw new Error('Unexpected permission override');if(method==='thread/start')start={method,params};return method==='initialize'?{}:{thread:{id:'thread'}};},notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace',fullAccess);
 await cli.startThread({cwd:'/workspace',instructions:'',safeSystem,runtimeMailboxPath:'/private/mailbox'});
 expect(start.params.sandbox).toBe(safeSystem?'read-only':'danger-full-access');
 expect(start.params).not.toHaveProperty('permissions');expect(start.params.config).not.toHaveProperty('permissions');
});

it.each([
 {sandbox_mode:'read-only',approval_policy:'never',sandbox_workspace_write:{network_access:false}},
 {default_permissions:'restricted-agent',permissions:{'restricted-agent':{filesystem:{'/sensitive':'none'},network:{enabled:false}}}},
])('derives a mailbox-only permission profile from the current native restriction: %j',async(config)=>{
 const calls:RpcMessage[]=[];
 const rpc={request:async(method:string,params:any)=>{calls.push({method,params});return method==='initialize'?{}:method==='config/read'?{config}:method==='thread/start'?{thread:{id:'thread'}}:{turn:{id:'turn'}};},notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace',false);
 await cli.startThread({cwd:'/workspace',instructions:'',mcp:[{name:'reader',transport:'stdio',command:'reader'}],runtimeWorkspaceRoots:['/workspace','/private/first/mailbox'],runtimeMailboxPath:'/private/first/mailbox'} as any);
 await (cli.resumeThread as any)('thread',[],'New command',undefined,['/workspace','/private/second/mailbox'],'/private/second/mailbox');
 const start=calls.find(c=>c.method==='thread/start')!.params, resume=calls.find(c=>c.method==='thread/resume')!.params;
 expect(start.permissions).toEqual(expect.stringMatching(/^mandala-cli-[0-9a-f]+$/));
 expect(start.config.permissions[start.permissions]).toEqual({extends:'default_permissions' in config?'restricted-agent':':read-only',filesystem:{'/private/first/mailbox':'write'}});
 expect(start.config.mcp_servers.reader).toMatchObject({command:'reader'});
 if(config.permissions)expect(start.config.permissions['restricted-agent']).toEqual(config.permissions['restricted-agent']);
 expect(resume.permissions).not.toBe(start.permissions);
 expect(resume.config.permissions[resume.permissions]).toEqual({extends:'default_permissions' in config?'restricted-agent':':read-only',filesystem:{'/private/second/mailbox':'write'}});
 expect(start).not.toHaveProperty('sandbox');expect(resume).not.toHaveProperty('sandbox');
 expect(start.config).not.toHaveProperty('sandbox_workspace_write');expect(resume.config).not.toHaveProperty('approval_policy');
 await cli.startTurn('thread','Use CLI',undefined,['/workspace','/private/second/mailbox']);
 expect(calls.find(c=>c.method==='turn/start')!.params).not.toHaveProperty('sandboxPolicy');
});

it('retains normalized base profiles while omitting null fields from native overrides',async()=>{
 const calls:RpcMessage[]=[];
 const config={default_permissions:'restricted-agent',permissions:{'restricted-agent':{description:null,extends:':read-only',workspace_roots:null,filesystem:{glob_scan_max_depth:0,'/sensitive':'deny'},network:{enabled:false,proxy_url:null,unix_sockets:[]}}}};
 const rpc={request:async(method:string,params:any)=>{
  calls.push({method,params});
  if(method==='initialize')return {};
  if(method==='config/read')return {config};
  if(['thread/start','thread/resume'].includes(method)) {
   if(!params.config.permissions['restricted-agent'])throw new Error('Derived profile extends undefined native profile');
   if(Object.values(params.config.permissions??{}).some((profile:any)=>profile.workspace_roots===null))throw new Error('Native override rejects null profile fields');
   return {thread:{id:'thread'}};
  }
  return {};
 },notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace',false);
 await expect(cli.startThread({cwd:'/workspace',instructions:'',runtimeMailboxPath:'/private/first/mailbox'})).resolves.toBe('thread');
 await expect(cli.resumeThread('thread',[],'New CLI',undefined,undefined,'/private/second/mailbox')).resolves.toBeUndefined();
 for(const call of calls.filter(c=>['thread/start','thread/resume'].includes(c.method??''))) {
  expect(call.params.config.permissions['restricted-agent']).toEqual({extends:':read-only',filesystem:{glob_scan_max_depth:0,'/sensitive':'deny'},network:{enabled:false,unix_sockets:[]}});
  expect(call.params.config.permissions[call.params.permissions].extends).toBe('restricted-agent');
 }
 expect(config.permissions['restricted-agent'].workspace_roots).toBeNull();
});

it('defaults ordinary new and resumed native threads to full access without an Agent override',async()=>{
 const calls:RpcMessage[]=[];
 const rpc={request:async(method:string,params:any)=>{calls.push({method,params});return method==='initialize'?{}:{thread:{id:'thread'}};},notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace');
 await cli.startThread({cwd:'/workspace',instructions:''});await cli.resumeThread('thread');
 expect(calls.filter(c=>['thread/start','thread/resume'].includes(c.method??'')).every(c=>c.params.sandbox==='danger-full-access')).toBe(true);
});

it('disables the retired built-in MCP on new and resumed threads while preserving third-party servers',async()=>{
 const calls:RpcMessage[]=[];
 const rpc={request:async(method:string,params:any)=>{calls.push({method,params});return method==='initialize'?{}:{thread:{id:'thread'}};},notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace');
 await cli.startThread({cwd:'/workspace',instructions:'',mcp:[{name:'reader',transport:'stdio',command:'reader',args:[]}]});
 await cli.resumeThread('previous-mcp-thread',[],'Use business CLI');
 const start=calls.find(c=>c.method==='thread/start')?.params;
 expect(start.config.mcp_servers.reader).toMatchObject({command:'reader'});
 expect(start.config.mcp_servers.openmana_tasks).toEqual({command:process.execPath,args:['--version'],enabled:false});
 expect(calls.find(c=>c.method==='thread/resume')?.params.config.mcp_servers.openmana_tasks).toEqual({command:process.execPath,args:['--version'],enabled:false});
});

it('sets fresh usage baseline and resets restored baseline before native replay (Codex 0.160.0)',async()=>{
 const events:RpcMessage[]=[];
 const rpc={request:async(method:string)=>{
  if(method==='thread/resume')events.push({method:'thread/tokenUsage/updated',params:{threadId:'thread'}});
  return method==='initialize'?{userAgent:'codex/0.160.0'}:method==='thread/resume'?{thread:{id:'thread'}}:{thread:{id:'thread'},model:'native-default'};
 },notify(){},reply(){},close(){}};
 const cli=await (connectCodex as any)(rpc,'/workspace',true,(event:RpcMessage)=>events.push(event));
 await cli.startThread({cwd:'/workspace',instructions:''});await cli.resumeThread('thread');
 expect(events.map(event=>event.method)).toEqual(['mandala/usageBaseline','mandala/usageBaseline','thread/tokenUsage/updated']);
 expect(events[0].params).toMatchObject({threadId:'thread',fresh:true,model:'native-default'});
 expect(events[1].params).toMatchObject({threadId:'thread',fresh:false});
});
it('refreshes resumed model-visible developer instructions instead of trusting a loaded thread override',async()=>{
 const calls:RpcMessage[]=[];const rpc={request:async(method:string,params:any)=>{calls.push({method,params});return method==='initialize'?{}:method==='config/read'?{config:{sandbox_mode:'workspace-write'}}:{thread:{id:'same-native'}};},notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace',false);await cli.startThread({cwd:'/workspace',instructions:'Old launcher'});await cli.resumeThread('same-native',[],'Fresh current launcher');
 const resumed=calls.findIndex(call=>call.method==='thread/resume'),injected=calls.findIndex(call=>call.method==='thread/inject_items');expect(injected).toBeGreaterThan(resumed);expect(calls[injected].params).toMatchObject({threadId:'same-native',items:[{type:'message',role:'developer',content:[{type:'input_text',text:expect.stringContaining('Fresh current launcher')}]}]});
});
it('fails closed when model-visible instruction refresh is rejected before the next native turn',async()=>{
 const rpc={request:async(method:string)=>{if(method==='thread/inject_items')throw Error('Instruction refresh unavailable');return method==='initialize'?{}:method==='config/read'?{config:{sandbox_mode:'workspace-write'}}:{thread:{id:'thread'}};},notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace',false);await expect(cli.resumeThread('thread',[],'Current launcher')).rejects.toThrow('Instruction refresh unavailable');
});
it('reloads scoped native permissions when the mailbox, current profile or restrictions change',async()=>{
 let config:any={sandbox_mode:'workspace-write',sandbox_workspace_write:{network_access:false}};
 const rpc={request:async(method:string)=>method==='initialize'?{}:method==='config/read'?{config:structuredClone(config)}:{thread:{id:'native'}},notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc,'/workspace',false);await cli.startThread({cwd:'/workspace',instructions:'first',runtimeMailboxPath:'/first/mailbox'});
 expect(await cli.requiresRuntimeReload!('/first/mailbox')).toBe(false);
 expect(await cli.requiresRuntimeReload!('/second/mailbox')).toBe(true);
 config.sandbox_workspace_write.network_access=true;expect(await cli.requiresRuntimeReload!('/first/mailbox')).toBe(true);
 config={sandbox_mode:'read-only'};expect(await cli.requiresRuntimeReload!('/first/mailbox')).toBe(true);
 config={default_permissions:'named',permissions:{named:{extends:':read-only',filesystem:{'/sensitive':'deny'}}}};expect(await cli.requiresRuntimeReload!('/first/mailbox')).toBe(true);
 await cli.startThread({cwd:'/workspace',instructions:'named baseline',runtimeMailboxPath:'/first/mailbox'});config={sandbox_mode:'workspace-write'};expect(await cli.requiresRuntimeReload!('/first/mailbox')).toBe(true);
});
it('the fixture reports an authoritative empty background-terminal list for safe native reload',async()=>{
 const rpc=createRpcClient(spawn(process.execPath,['tests/fixtures/fake-cli.mjs'],{stdio:'pipe'}),{}),cli=await connectCodex(rpc);
 try{await cli.startThread({cwd:'/tmp',instructions:'Synthetic fixture only'});expect(await rpc.request('thread/backgroundTerminals/list',{threadId:'native-1'})).toEqual({data:[],nextCursor:null});await expect(cli.assertReloadable!('native-1')).resolves.toBeUndefined();}finally{await cli.close();}
});
it('a malformed native background response still blocks reload without closing its client',async()=>{
 let closed=0;const rpc={request:async(method:string)=>method==='initialize'?{}:{threadId:'thread'},notify(){},reply(){},close(){closed++;}};const cli=await connectCodex(rpc);await expect(cli.assertReloadable!('thread')).rejects.toMatchObject({code:'native_background_check_failed'});expect(closed).toBe(0);
});

it.each(['reload','context'] as const)('recovers an unloaded persisted thread before %s inspection',async operation=>{
 let loaded=false;const calls:RpcMessage[]=[];
 const thread=()=>({id:'persisted',status:{type:loaded?'idle':'notLoaded'},turns:[{id:'done',status:'completed',items:[{type:'contextCompaction'}]}]});
 const rpc={async request(method:string,params:any){calls.push({method,params});
  if(method==='initialize')return {};
  if(method==='thread/read')return {thread:thread()};
  if(method==='thread/backgroundTerminals/list'){if(!loaded)throw Error('thread not found: persisted');return {data:[],nextCursor:null};}
  if(method==='thread/resume'){loaded=true;return {thread:thread()};}
  throw Error('Unexpected RPC: '+method);
 },notify(){},reply(){},close(){}};
 const cli=await connectCodex(rpc);
 if(operation==='reload')await expect(cli.assertReloadable!('persisted')).resolves.toBeUndefined();
 else expect(await cli.inspectContext!('persisted')).toEqual({settled:true,completedCompactions:['done']});
 expect(calls.filter(call=>call.method==='thread/resume')).toEqual([{method:'thread/resume',params:{threadId:'persisted'}}]);
 expect(calls.some(call=>call.method==='turn/start'||call.method==='thread/start')).toBe(false);
});

it('can inspect a cold thread whose transient mailbox profile no longer exists', async () => {
  let loaded = false;
  const calls: RpcMessage[] = [];
  const thread = () => ({id: 'persisted', status: {type: loaded ? 'idle' : 'notLoaded'}, turns: [{status: 'completed'}]});
  const missingProfile = new RpcResponseError(
    'failed to load configuration: Could not load saved permission profile `mandala-cli-0123456789abcdef01234567`',
    -32600,
  );
  const rpc = {
    async request(method: string, params?: {permissions?: string; approvalPolicy?: string}) {
      calls.push({method, params});
      if (method === 'initialize') return {};
      if (method === 'thread/read') return {thread: thread()};
      if (method === 'thread/backgroundTerminals/list') {
        if (!loaded) throw new Error('thread not found: persisted');
        return {data: [], nextCursor: null};
      }
      if (method === 'thread/resume') {
        if (!params?.permissions) throw missingProfile;
        expect(params).toMatchObject({permissions: ':read-only', approvalPolicy: 'never'});
        loaded = true;
        return {thread: thread()};
      }
      throw new Error('Unexpected RPC: ' + method);
    }, notify() {}, reply() {}, close() {},
  };
  const cli = await connectCodex(rpc);
  await expect(cli.inspectContext!('persisted')).rejects.toBe(missingProfile);
  await expect(cli.inspectContext!('persisted', readOnlyContextResume)).resolves.toMatchObject({settled: true});
  expect(calls.filter(call => call.method === 'thread/resume')).toHaveLength(3);
});

it.each(['background','active','unfinished','wrong-id','missing-turns','writer-conflict','resumed-active','timeout'] as const)('cold inspection preserves uncertain or occupied native work: %s',async mode=>{
 let loaded=false,resumes=0,closed=0;
 const rpc={async request(method:string){
  if(method==='initialize')return {};
  if(method==='thread/backgroundTerminals/list'){
   if(mode==='timeout')throw Error('CLI request timed out: thread/backgroundTerminals/list');
   if(!loaded)throw Error('thread not found: persisted');
   return {data:[{processId:'still-running'}],nextCursor:null};
  }
  if(method==='thread/read')return {thread:{id:mode==='wrong-id'?'other':'persisted',status:{type:mode==='active'?'active':'notLoaded'},...(mode==='missing-turns'?{}:{turns:[{id:'old',status:mode==='unfinished'?'inProgress':'completed'}]})}};
  if(method==='thread/resume'){resumes++;if(mode==='writer-conflict')throw Error('thread persisted already has an active writer');loaded=true;return {thread:{id:'persisted',status:{type:mode==='resumed-active'?'active':'idle'},turns:[{id:'old',status:'completed'}]}};}
  throw Error('Unexpected RPC: '+method);
 },notify(){},reply(){},close(){closed++;}};
 const cli=await connectCodex(rpc);
 await expect(cli.assertReloadable!('persisted')).rejects.toMatchObject({code:mode==='background'?'native_background_active':'native_background_check_failed'});
 expect(resumes).toBe(['background','writer-conflict','resumed-active'].includes(mode)?1:0);expect(closed).toBe(0);
});

it.each(['owned','sibling','unattributed','duplicate','missing-target','next-page'] as const)('checks which turn owns live background terminals: %s',async mode=>{
 const command=(id:string)=>({type:'commandExecution',id}),target='old',sibling='other',calls:string[]=[];
 const rpc={async request(method:string,params?:{cursor?:string}){
  calls.push(method);
  if(method==='initialize')return {};
  if(method==='thread/read')return {thread:{id:'session',turns:[
   ...(mode==='missing-target'?[]:[{id:target,items:[command('own')]}]),
   {id:sibling,items:[command('other'),...(mode==='duplicate'?[command('own')]:[])]},
  ]}};
  if(method==='thread/backgroundTerminals/list')return {data:[{itemId:mode==='unattributed'?'unknown':mode==='sibling'||mode==='missing-target'||mode==='next-page'&&!params?.cursor?'other':'own'}],
   nextCursor:mode==='next-page'&&!params?.cursor?'page2':null};
  throw Error('Unexpected RPC call');
 },notify(){},reply(){},close(){}};
 const client=await connectCodex(rpc);
 const check=client.assertReloadable!('session',target);
 if(mode==='sibling')await expect(check).resolves.toBeUndefined();else await expect(check).rejects.toMatchObject({status:409});
 expect(calls.every(method=>['initialize','thread/backgroundTerminals/list','thread/read'].includes(method))).toBe(true);
 await client.close();
});

it.each(['own','sibling','unattributed','shared-process','shared-history','ambiguous-item','missing-pid','no-ack','still-live','unfinished'] as const)(
 'terminates only a withdrawn turn’s uniquely owned process and confirms disappearance: %s',async mode=>{
 const calls:{method:string;params:any}[]=[],own={itemId:'owned',processId:'pid-a'},other={itemId:'sibling',processId:'pid-b'};
 const command=(id:string,processId?:string)=>({type:'commandExecution',id,processId});
 let ownLive=mode!=='sibling';
 const rpc={async request(method:string,params?:any){
  calls.push({method,params});if(method==='initialize')return {};
  if(method==='thread/read')return {thread:{id:'thread',turns:[
   {id:'old',status:mode==='unfinished'?'inProgress':'interrupted',items:[command('owned','pid-a')]},
   {id:'other',status:'inProgress',items:[command('sibling',mode==='shared-history'?'pid-a':'pid-b'),...(mode==='ambiguous-item'?[command('owned')]:[])]},
  ]}};
  if(method==='thread/backgroundTerminals/list'){
   if(params.cursor==='other-page')return {data:[mode==='shared-process'?{...other,processId:'pid-a'}:other],nextCursor:null};
   const item=mode==='unattributed'?{...own,itemId:'unknown'}:mode==='missing-pid'?{itemId:'owned'}:own;
   return {data:ownLive?[item]:[],nextCursor:'other-page'};
  }
  if(method==='thread/backgroundTerminals/terminate'){if(mode!=='still-live')ownLive=false;return {terminated:mode!=='no-ack'};}
  throw Error('Unexpected RPC call');
 },notify(){},reply(){},close(){}};
 const client=await connectCodex(rpc),check=client.releaseTurnBackground!('thread','old');
 if(mode==='own'||mode==='sibling')await expect(check).resolves.toBeUndefined();else await expect(check).rejects.toMatchObject({status:409});
 const killed=calls.filter(c=>c.method==='thread/backgroundTerminals/terminate');
 expect(killed.map(c=>c.params)).toEqual(['own','no-ack','still-live'].includes(mode)?[{threadId:'thread',processId:'pid-a'}]:[]);
 if(killed.length){
  expect(calls.slice(0,calls.indexOf(killed[0])).some(c=>c.params?.cursor==='other-page')).toBe(true);
  if(mode!=='no-ack')expect(calls.slice(calls.indexOf(killed[0])+1).some(c=>c.method==='thread/backgroundTerminals/list')).toBe(true);
 }
 await client.close();
});
