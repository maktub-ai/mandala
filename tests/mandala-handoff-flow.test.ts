import {mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {findCommand} from '../cli/commands.mjs';
import type {AgentMessage} from '../shared/agent-messages';
import type {Run} from '../shared/tasks';
import type {CollaborationHandoff} from '../shared/collaboration-handoff';
import {DomainError} from '../shared/workspace-contracts';
import type {CodexClient,CodexOptions} from '../server/codex';
import {readConfig,writeConfig} from '../server/config';
import {ensureMandalaConversation,mandalaContextBoundary} from '../server/mandala';
import {createSessionManager} from '../server/sessions';
import {openStore} from '../server/store';
import {businessCliContext} from './business-cli-context';
import {ensureConfiguredMandala} from './configured-mandala';
import {loadAttachments,saveAttachment} from '../server/attachments';
import {createAssetFiles} from '../server/asset-files';
import {createAssets} from '../server/assets';
import type {VersionRef} from '../shared/workspace-contracts';
import {createMessageReference} from '../server/composer-references';

type NativeTurn={options:CodexOptions;thread:string;turnId:string;token:string;text:string;instructions:string;stopping?:boolean};
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
async function setup(prepare?:(entry:NativeTurn)=>Promise<void>,native?:{
 probe:(thread:string,turn?:string)=>Promise<void>;interrupt:(entry:NativeTurn,thread:string,turn:string)=>void;
 releaseBackground?:(thread:string,turn:string)=>Promise<void>;
}){
 const home=await mkdtemp(join(tmpdir(),'mandala-handoff-flow-')),store=openStore(home);
 const first=await ensureConfiguredMandala(home);
 await writeConfig(home,{...first.config,agents:[...first.config.agents,...['a','b'].map(id=>({
  id,name:id.toUpperCase(),instructions:'Check the request',defaultCli:'codex' as const,models:{},skills:[],mcp:[],
 }))]},first.revision);
 const entries:NativeTurn[]=[];
 const factory=async(options:CodexOptions):Promise<CodexClient>=>{
  const entry:NativeTurn={options,thread:'native-'+entries.length,turnId:'turn-'+entries.length,token:'',text:'',instructions:''};
  entries.push(entry);
  const bind=(instructions?:string)=>{entry.instructions=instructions??'';entry.token=businessCliContext(instructions).token;};
  return {getStatus:async()=>({status:'ready',version:'fixture'}),listModels:async()=>[],
   startThread:async input=>{bind(input.instructions);return entry.thread;},
   resumeThread:async(id,_model,instructions)=>{entry.thread=id;bind(instructions);},forkThread:async()=>entry.thread,
   prepareTurn:prepare?()=>prepare(entry):undefined,startTurn:async(_id,text)=>{entry.text=text;return entry.turnId;},
   assertReloadable:async(thread:string,turn?:string)=>native?.probe(thread,turn),
   ...(native?.releaseBackground?{releaseTurnBackground:native.releaseBackground}:{}),
   interrupt:async(thread,turn)=>{entry.stopping=true;native?.interrupt(entry,thread,turn);},replyApproval(){},close(){}};
 };
 const manager=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);
 cleanup.push(async()=>{await manager.close();store.close();await rm(home,{recursive:true,force:true});});
 const main=ensureMandalaConversation(store,(await readConfig(home)).config);
 const finish=(entry:NativeTurn,status='completed')=>entry.options.onEvent({method:'turn/completed',params:{threadId:entry.thread,turn:{id:entry.turnId,status}}});
 const started=(entry:NativeTurn)=>entry.options.onEvent({method:'turn/started',params:{threadId:entry.thread,turn:{id:entry.turnId}}});
 return {home,manager,store,main,entries,finish,started,factory};
}
async function submitMaterials(fixture:Awaited<ReturnType<typeof setup>>,files:{name:string;bytes:Buffer}[]){
 const {home,main,store,manager}=fixture,owner={userId:store.ownerUserId};
 const saved=await Promise.all(files.map(file=>saveAttachment(home,main.id,file.name,file.bytes)));
 await manager.send(main.id,'Reconcile totals and explain the source calculation',await loadAttachments(home,main.id,saved.map(item=>item.id)));
 const refs=saved.map(item=>store.database.prepare('SELECT asset_id AS assetId,version_id AS versionId FROM attachment_asset_links WHERE conversation_id=? AND attachment_id=?').get(main.id,item.id) as VersionRef);
 const assets=createAssets(store,createAssetFiles(home));
 const grant=(ref:VersionRef,agents:string[])=>assets.setAccess(owner,ref.assetId,{mode:'selected',agentIds:[main.agentId,...agents]},assets.getAuthorizedAsset(owner,ref.assetId).revision);
 return {refs,grant};
}

it('hands the selected workbook to the chosen specialist without a manual share and limits its download to that version',async()=>{
 const f=await setup(),{manager,main,entries,finish}=f,bytes=Buffer.from([80,75,3,4,0,253,255]);
 const cfg=await readConfig(f.home);
 await writeConfig(f.home,{...cfg.config,agents:cfg.config.agents.map(agent=>agent.id==='a'?{...agent,routingRemit:'Pricing and invoice reconciliation',runtime:{codex:{fullAccess:false}}}:agent)},cfg.revision);
 const {refs:[workbook,privateNote],grant}=await submitMaterials(f,[{name:'totals.xlsx',bytes},{name:'private-note.txt',bytes:Buffer.from('PRIVATE_SIBLING_FACTS')}]);
 const args={targetAgentId:'a',targetProjectId:null,text:'Explain how invoice totals are calculated and return discrepancies.',policy:'notify',sourceFiles:[workbook]};
 const token=entries[0].token;
 expect(entries[0].instructions).toContain('"currentRequestAttachment":true');
 expect(entries[0].instructions).toContain('"sharing":{"mode":"owner"}');
 const sent=await manager.callBoundTool(token,'message_ask',args,'reconcile') as AgentMessage;
 expect(await manager.callBoundTool(token,'message_ask',args,'reconcile')).toMatchObject({id:sent.id});
 await expect(manager.callBoundTool(token,'message_ask',{...args,sourceFiles:undefined},'reconcile')).rejects.toMatchObject({code:'idempotency_conflict'});
 await expect.poll(()=>entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes(args.text))?.text).toContain(args.text);
 const worker=entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes(args.text))!;
 // The user can check exactly what was asked and which file version went with it.
 expect(manager.getAgentMessage(sent.id).files).toEqual([{...workbook,title:'totals.xlsx',ordinal:1,names:['totals.xlsx']}]);
 const delivery=await manager.getAgentMessageDelivery(sent.id);
 expect(delivery.text).toContain('[Mandala collaboration request]');
 expect(delivery.text).toContain(args.text);
 expect(delivery.fileContext).toContain(workbook.versionId);
 expect(delivery.fileContext).not.toContain(privateNote.versionId);
 const brief=worker.instructions+'\n'+worker.text;
 expect(brief).toContain('You are "A"');
 expect(brief).toContain('Check the request');
 expect(brief).toContain('Pricing and invoice reconciliation');
 expect(brief).toContain(workbook.versionId);
 expect(brief).toContain('totals.xlsx');
 expect(brief).toContain('--output');
 for(const forbidden of [privateNote.versionId,'private-note.txt','PRIVATE_SIBLING_FACTS','/attachments/',main.id,bytes.toString('base64')])expect(brief).not.toContain(forbidden);
 const download={...workbook,fileId:'0',byteOffset:0};
 expect(await manager.callBoundTool(worker.token,'artifact_read',download,'read')).toMatchObject({chunk:bytes.toString('base64'),size:bytes.length});
 const bound=businessCliContext(worker.instructions),inputDirectory=join(bound.mailboxPath!,'inputs'),output=join(inputDirectory,'worker-copy.xlsx');
 expect(worker.instructions).toContain(JSON.stringify(inputDirectory));
 await promisify(execFile)(process.execPath,[join(process.cwd(),'cli','mandala.mjs'),'assets','read',workbook.assetId,workbook.versionId,'0','--output',output],{env:{...process.env,MANDALA_CONTEXT:bound.contextFile}});
 expect(await readFile(output)).toEqual(bytes);
 const alias=join(f.home,'mailbox-alias');
 await symlink(bound.mailboxPath!,alias,process.platform==='win32'?'junction':'dir');
 for(const root of [bound.mailboxPath!,alias]){
  const protocolRoot=join(root,'ordinary.xlsx');
  await expect(promisify(execFile)(process.execPath,[join(process.cwd(),'cli','mandala.mjs'),'assets','read',workbook.assetId,workbook.versionId,'0','--output',protocolRoot],{env:{...process.env,MANDALA_CONTEXT:bound.contextFile}})).rejects.toMatchObject({stderr:expect.stringContaining('private_output_required')});
  await expect(readFile(protocolRoot)).rejects.toMatchObject({code:'ENOENT'});
 }
 await expect(manager.callBoundTool(worker.token,'artifact_read',{...privateNote,fileId:'0',byteOffset:0},'sibling')).rejects.toMatchObject({status:403});
 finish(worker);finish(entries[0]);
 await expect(readFile(output)).rejects.toMatchObject({code:'ENOENT'});
 await manager.send(main.id,'Clarify the same invoice rounding, then withdraw the inquiry if access changes');
 const liveMain=entries.filter(entry=>entry.thread===entries[0].thread).at(-1)!;
 const followup=await manager.callBoundTool(liveMain.token,'message_ask',{targetAgentId:'a',targetProjectId:null,targetConversationId:sent.targetConversationId,text:'Verify the rounding rule',policy:'notify'},'rounding') as AgentMessage;
 await expect.poll(()=>entries.find(entry=>entry.text.includes('Verify the rounding rule'))?.thread).toBe(worker.thread);
 const resumed=entries.find(entry=>entry.text.includes('Verify the rounding rule'))!;
 expect(resumed.instructions).toContain('Pricing and invoice reconciliation');
 expect(await manager.callBoundTool(resumed.token,'artifact_read',download,'read-resumed')).toMatchObject({chunk:bytes.toString('base64')});
 // A sharing policy the user sets afterwards supersedes Mandala's handoff.
 grant(workbook,[]);
 await expect(manager.callBoundTool(resumed.token,'artifact_read',download,'after-revoke')).rejects.toMatchObject({status:403});
 finish(resumed);finish(liveMain);
 await expect(async()=>manager.send(sent.targetConversationId,'Continue using the same findings')).rejects.toMatchObject({status:403});
 await manager.send(main.id,'Withdraw this inquiry '+sent.id);
 expect(mandalaContextBoundary(f.store,main.id)).toBeGreaterThan(sent.sourceRequestEventId!);
 const withdrawing=entries.find(entry=>entry.text.includes('Withdraw this inquiry '+sent.id))!;
 await expect(manager.callBoundTool(liveMain.token,'mandala_withdraw',{messageId:sent.id},'expired')).rejects.toMatchObject({status:403});
 await expect(manager.callBoundTool(withdrawing.token,'mandala_reassign',{messageId:sent.id,targetAgentId:'b',projectId:null,correction:'Review'},'reassign')).rejects.toMatchObject({status:403});
 const result=await manager.callBoundTool(withdrawing.token,'mandala_withdraw',{messageId:sent.id},'withdraw') as CollaborationHandoff;
 expect(result).toMatchObject({phase:'withdrawn',from:{messageId:sent.id}});
 expect(result.from).toEqual({messageId:sent.id});expect(result.taskTitle).toBeUndefined();
 const second=await manager.callBoundTool(withdrawing.token,'mandala_withdraw',{messageId:followup.id},'withdraw-follow-up') as CollaborationHandoff;
 expect(second.from).toEqual({messageId:followup.id});expect(second.taskTitle).toBeUndefined();
 for(const event of f.store.listEvents(main.id,mandalaContextBoundary(f.store,main.id))){
  const data=JSON.stringify(event.data);
  expect(data).not.toContain(args.text);
  expect(data).not.toContain(followup.text);
  expect(data).not.toContain(workbook.versionId);
 }
});

it('keeps earlier uploads in the current context selectable and checks the replacement recipient before reassigning a file inquiry',async()=>{
 const f=await setup(),{manager,main,entries,finish}=f;
 const {refs:[original],grant}=await submitMaterials(f,[{name:'original.csv',bytes:Buffer.from('total\n7')}]);
 grant(original,['a']);
 const args={targetAgentId:'a',targetProjectId:null,text:'Reconcile total',sourceFiles:[original],policy:'notify'};
 const sent=await manager.callBoundTool(entries[0].token,'message_ask',args,'first') as AgentMessage;
 await expect.poll(()=>entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes(args.text))?.text).toContain(args.text);
 const a=entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes(args.text))!;
 finish(a);finish(entries[0]);
 const {refs:[later]}=await submitMaterials(f,[{name:'later-private.csv',bytes:Buffer.from('other\n17')}]);
 const mainTurn=entries.filter(entry=>entry.thread===entries[0].thread).at(-1)!;
 // The user may send a file first and name who should look at it in a later message.
 expect(await manager.callBoundTool(mainTurn.token,'message_ask',args,'earlier-file')).toMatchObject({targetAgentId:'a'});
 const correction={messageId:sent.id,targetAgentId:'b',projectId:null,correction:'Include rounding'};
 await expect(manager.callBoundTool(mainTurn.token,'mandala_reassign',correction,'redirect')).rejects.toMatchObject({code:'inquiry_file_unavailable'});
 grant(original,['a','b']);
 const result=await manager.callBoundTool(mainTurn.token,'mandala_reassign',correction,'redirect') as CollaborationHandoff;
 expect(result.phase).toBe('transferred');
 await expect.poll(()=>entries.find(entry=>entry.text.includes(correction.correction))?.text).toContain(correction.correction);
 const b=entries.find(entry=>entry.text.includes(correction.correction))!,brief=b.instructions+'\n'+b.text;
 expect(brief).toContain(original.versionId);
 expect(brief).not.toContain(later.versionId);
 expect(await manager.callBoundTool(b.token,'artifact_read',{...original,fileId:'0'},'read')).toMatchObject({text:'total\n7'});
});
it('checks the calling Project on file-derived replies, history and selected excerpts, including just before native submission',async()=>{
 let gate=false,entered=false,release=()=>{};
 const f=await setup(async()=>{if(gate){entered=true;await new Promise<void>(resolve=>{release=resolve;});}});
 const {home,store,manager,main,entries,finish}=f,cfg=await readConfig(home);
 const projects=await Promise.all(['p','q'].map(async id=>{const cwd=join(home,id);await mkdir(cwd);return {id,name:id,cwd,agentIds:['a','b'],resources:[],mcp:[],skills:[]};}));
 await writeConfig(home,{...cfg.config,projects},cfg.revision);
 const {refs:[file]}=await submitMaterials(f,[{name:'p-only.csv',bytes:Buffer.from('amount\n147')}]);
 const assets=createAssets(store,createAssetFiles(home)),owner={userId:store.ownerUserId};
 const policy=(projectIds:string[])=>assets.setAccess(owner,file.assetId,{mode:'selected',agentIds:[main.agentId],projectIds},assets.getAuthorizedAsset(owner,file.assetId).revision);
 policy(['p']);
 const inquiry=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:'p',sourceFiles:[file],text:'Compute the subtotal',policy:'notify'},'p-ask') as AgentMessage;
 await expect.poll(()=>entries.find(entry=>entry.text.includes('Compute the subtotal'))?.text).toBeTruthy();
 const worker=entries.find(entry=>entry.text.includes('Compute the subtotal'))!,evidence='P-only subtotal = 147';
 const projectOnly=await manager.create('q','',undefined,'codex');
 await manager.send(projectOnly.id,'Project without a configured Agent');
 const anonymous=entries.find(entry=>entry.text==='Project without a configured Agent')!;
 await expect(manager.callBoundTool(anonymous.token,'message_read',{messageId:inquiry.id},'no-principal')).rejects.toMatchObject({status:403});
 finish(anonymous);
 worker.options.onEvent({method:'item/completed',params:{threadId:worker.thread,turnId:worker.turnId,item:{id:'subtotal',type:'agentMessage',phase:'final_answer',text:evidence}}});
 finish(worker);
 const resultEvent=store.appendEvent(inquiry.targetConversationId,'text',{text:evidence,itemId:'visible'});
 expect(await manager.callBoundTool(entries[0].token,'message_read',{messageId:inquiry.id},'owner')).toMatchObject({reply:evidence});
 const peerP=await manager.create('p','a'),peerQ=await manager.create('q','a');
 const readHistory=(token:string,command:string)=>manager.callBoundTool(token,command,{conversationId:inquiry.targetConversationId},'history');
 const quote={sourceConversationId:inquiry.targetConversationId,eventId:resultEvent.id,text:evidence};
 const refArgs=(conversationId:string)=>({home,store,manager,config:{...cfg.config,projects},principal:owner,conversationId});
 await manager.send(peerP.id,'Read P evidence');
 const p=entries.find(entry=>entry.text==='Read P evidence')!;
 expect(await manager.callBoundTool(p.token,'message_read',{messageId:inquiry.id},'p')).toMatchObject({reply:evidence});
 expect(JSON.stringify(await readHistory(p.token,'conversation_history'))).toContain(evidence);
 expect((await createMessageReference(refArgs(peerP.id),quote)).detail).toBe(evidence);
 const invocation=store.database.prepare('SELECT invocation_id AS id FROM file_execution_scopes WHERE conversation_id=?').get(peerP.id)!.id as string;
 await writeFile(join(home,'outputs','conversations',peerP.id,invocation,'report.txt'),evidence);
 const report=await manager.callBoundTool(p.token,'artifact_publish',{title:'Derived report',files:[{path:'report.txt'}]},'report') as {version:{provenance:{sourceVersions:VersionRef[]}}};
 expect(report.version.provenance.sourceVersions).toContainEqual(file);
 await expect(manager.callBoundTool(p.token,'artifact_read',{...file,fileId:'0',byteOffset:0},'no-download')).rejects.toMatchObject({status:403});
 p.options.onEvent({method:'item/completed',params:{threadId:p.thread,turnId:p.turnId,item:{id:'repeated',type:'agentMessage',phase:'final_answer',text:evidence}}});
 finish(p);
 const fork=await manager.fork(peerP.id),plain=await manager.create('p','a');
 await manager.send(peerQ.id,'Read Q evidence');
 const q=entries.find(entry=>entry.text==='Read Q evidence')!;
 await expect(manager.callBoundTool(q.token,'message_read',{messageId:inquiry.id},'q')).rejects.toMatchObject({status:403});
 for(const command of ['conversation_read','conversation_history'])await expect(readHistory(q.token,command)).rejects.toMatchObject({status:403});
 await expect(createMessageReference(refArgs(peerQ.id),quote)).rejects.toMatchObject({status:403});
 for(const derived of [peerP.id,fork.id])await expect(manager.callBoundTool(q.token,'conversation_history',{conversationId:derived},'derived')).rejects.toMatchObject({status:403});
 const publicEvent=store.appendEvent(plain.id,'text',{text:'Standalone public wording',itemId:'public'});
 expect((await createMessageReference(refArgs(peerQ.id),{sourceConversationId:plain.id,eventId:publicEvent.id,text:'public wording'})).detail).toBe('public wording');
 expect(JSON.stringify(await manager.callBoundTool(q.token,'conversation_history',{conversationId:plain.id},'public'))).toContain('Standalone public wording');
 finish(q);
 policy(['p','q']);
 const selected=await createMessageReference(refArgs(peerQ.id),quote);
 gate=true;
 try{
  const send=manager.send(peerQ.id,'Inspect selected evidence',[],[{id:selected.id}]);
  const rejected=expect(send).rejects.toMatchObject({status:403});
  await expect.poll(()=>entered).toBe(true);policy(['p']);gate=false;release();
  await rejected;
  expect(entries.some(entry=>entry.text.includes('Inspect selected evidence'))).toBe(false);
 }finally{gate=false;release();}
});

it('rechecks a pinned file after native preparation and retains precisely that selection for a retry',async()=>{
 let gate=false,release=()=>{},reached=false;
 const f=await setup(async entry=>{if(gate&&entry.thread!=='native-0'){reached=true;await new Promise<void>(done=>{release=done;});}});
 const {manager,entries}=f,{refs:[selected],grant}=await submitMaterials(f,[{name:'amount.csv',bytes:Buffer.from('amount\n16')}]);
 grant(selected,['a']);gate=true;
 const args={targetAgentId:'a',targetProjectId:null,automatic:true,policy:'notify',text:'Verify this total',sourceFiles:[selected]};
 const message=await manager.callBoundTool(entries[0].token,'message_ask',args,'auto') as AgentMessage;
 try{
  await expect(manager.callBoundTool(entries[0].token,'message_ask',{...args,sourceFiles:undefined},'again')).rejects.toMatchObject({code:'idempotency_conflict'});
  await expect.poll(()=>reached).toBe(true);
  grant(selected,[]);gate=false;release();
  await expect.poll(()=>f.store.listEvents(message.targetConversationId,0).some(event=>event.kind==='error')).toBe(true);
  expect(entries.filter(entry=>entry.text.includes(args.text))).toHaveLength(0);
  expect(entries.filter(entry=>entry.thread!=='native-0').map(entry=>entry.instructions).join('')).not.toContain(selected.versionId);
  grant(selected,['a']);
  const retry=manager.getAgentMessage(message.id);
  expect(retry.retryAttemptId).toBeTruthy();
  grant(selected,[]);
  await expect(manager.retryAgentMessage(message.id,retry.retryAttemptId!)).rejects.toMatchObject({status:403});
  grant(selected,['a']);
  expect(await manager.retryAgentMessage(message.id,retry.retryAttemptId!)).toMatchObject({id:message.id});
  await expect.poll(()=>entries.find(entry=>entry.text.includes(args.text))?.text).toContain(selected.versionId);
 }finally{gate=false;release();}
});
it('requires a Project inquiry sender to retain read access to the existing receiver’s file-derived answer',async()=>{
 const f=await setup(),{home,manager,store,main,entries,finish}=f,cfg=await readConfig(home);
 const cwd=join(home,'project');await mkdir(cwd);
 await writeConfig(home,{...cfg.config,projects:[{id:'p',name:'P',cwd,agentIds:['a','b'],resources:[],mcp:[],skills:[]}]},cfg.revision);
 const {refs:[file],grant}=await submitMaterials(f,[{name:'worker.csv',bytes:Buffer.from('value\n2')}]);grant(file,['a']);
 const first=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:'p',text:'Initial file review',policy:'notify',sourceFiles:[file]},'origin') as AgentMessage;
 await expect.poll(()=>entries.find(entry=>entry.text.includes('Initial file review'))?.text).toBeTruthy();
 finish(entries.find(entry=>entry.text.includes('Initial file review'))!);
 const source=await manager.create('p','b');await manager.send(source.id,'Ask the existing reviewer');
 const b=entries.find(entry=>entry.text==='Ask the existing reviewer')!;
 const ask={targetAgentId:'a',targetConversationId:first.targetConversationId,text:'Give the derived subtotal',policy:'resume'};
 await expect(manager.callBoundTool(b.token,'message_ask',ask,'ordinary')).rejects.toMatchObject({status:403});
 grant(file,['a','b']);
 const second=await manager.callBoundTool(b.token,'message_ask',ask,'ordinary') as AgentMessage;
 finish(b);
 await expect.poll(()=>entries.find(entry=>entry.text.includes(ask.text))?.text).toBeTruthy();
 const answer=entries.find(entry=>entry.text.includes(ask.text))!,evidence='Protected subtotal from earlier workbook';
 grant(file,['a']);
 answer.options.onEvent({method:'item/completed',params:{threadId:answer.thread,turnId:answer.turnId,item:{id:'calculated',type:'agentMessage',phase:'final_answer',text:evidence}}});
 finish(answer);
 await expect.poll(()=>store.database.prepare('SELECT reply_state FROM agent_messages WHERE id=?').get(second.id)?.reply_state).toBe('parked');
 expect(store.listEvents(source.id,0).some(event=>JSON.stringify(event.data).includes(evidence))).toBe(false);
 expect(entries.some(entry=>entry.text.includes(evidence))).toBe(false);
});
it.each(['message','execution'] as const)('waits through restart for the interrupted %s background commands before B receives one assignment',async kind=>{
 let worker:NativeTurn|undefined,background:'busy'|'unreachable'|'idle'='busy';
 const probes:string[][]=[],interrupts:string[][]=[];
 const {home,manager,store,main,entries,finish,started,factory}=await setup(undefined,{
  async probe(thread,turn){
   if(thread!==worker?.thread)return;
   probes.push([thread,turn??'']);
   if(background!=='idle')throw new DomainError(background==='busy'?'native_background_active':'native_background_check_failed',409,'Background command state');
  },
  interrupt(entry,thread,turn){
   interrupts.push([thread,turn]);
   entry.options.onEvent({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'interrupted'}}});
  },
 });
 const brief='Verify the revised invoice',criteria=[{id:'check',text:brief,checkRef:null}];
 await manager.send(main.id,'Let A check the invoice');
 const token=entries[0].token;
 let id:string,address:{messageId:string}|{executionId:string};
 if(kind==='message'){
  const message=await manager.callBoundTool(token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:brief,policy:'notify'},'ask') as AgentMessage;
  id=message.id;address={messageId:id};
 }else{
  const task=await manager.callBoundTool(token,'mandala_create',{goal:brief,criteria,projectId:null},'task') as {id:string};
  const run=await manager.callBoundTool(token,'mandala_delegate',{taskId:task.id,targetAgentId:'a',projectId:null,request:brief,criteria},'assign') as Run;
  id=run.executionId;address={executionId:id};
 }
 await expect.poll(()=>entries.find(e=>e.thread!==entries[0].thread&&e.text.includes(brief))?.text).toContain(brief);
 worker=entries.find(e=>e.thread!==entries[0].thread&&e.text.includes(brief))!;
 started(worker);finish(entries[0]);
 await manager.send(main.id,'Give the invoice check to B');
 const mainTurn=entries.filter(e=>e.thread===entries[0].thread).at(-1)!;
 const receipt=await manager.callBoundTool(mainTurn.token,'mandala_reassign',{...address,targetAgentId:'b',projectId:null,correction:'Include sales tax'},'redirect') as CollaborationHandoff;
 expect(receipt.phase).toBe('stopping');
 expect(interrupts).toEqual([[worker.thread,worker.turnId]]);expect(probes).toContainEqual([worker.thread,worker.turnId]);
 expect(store.listConversations().filter(c=>c.agentId==='b')).toHaveLength(0);
 await manager.close();
 const reopened=openStore(home),recovered=createSessionManager(reopened,async()=>(await readConfig(home)).config,factory,undefined,home);
 cleanup.push(async()=>{await recovered.close();reopened.close();});
 background='unreachable';
 expect(await recovered.releaseCollaboration(kind,id)).toBe('waiting');
 expect(reopened.listConversations().filter(c=>c.agentId==='b')).toHaveLength(0);
 background='idle';await recovered.reconcileRuns('local');
 expect(reopened.database.prepare('SELECT stage FROM collaboration_handoffs WHERE id=?').get(receipt.id)?.stage).toBe('transferred');
 await expect.poll(()=>entries.filter(e=>e.text.includes(brief)&&e.text.includes('Include sales tax'))).toHaveLength(1);
 expect(probes.every(([thread,turn])=>thread===worker!.thread&&turn===worker!.turnId)).toBe(true);
 expect(interrupts).toHaveLength(1);
});
it('targets the acknowledged native turn when its provider omits the started notification',async()=>{
 const interrupts:string[][]=[];
 const {manager,main,entries,finish}=await setup(undefined,{probe:async()=>{},interrupt(entry,thread,turn){
  interrupts.push([thread,turn]);entry.options.onEvent({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'interrupted'}}});
 }});
 await manager.send(main.id,'Ask A to check the approval');
 const message=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:'Check the approval',policy:'notify'},'ask') as AgentMessage;
 await expect.poll(()=>manager.getAgentMessage(message.id).state).toBe('running');
 const worker=entries.find(e=>e.text.includes('Check the approval'))!;finish(entries[0]);
 expect(await manager.releaseCollaboration('message',message.id)).toBe('released');
 expect(interrupts).toEqual([[worker.thread,worker.turnId]]);
});
it.each([true,false])('reopens the exact background stop intent only if the old turn was interrupted by withdrawal (was running=%s)',async wasRunning=>{
 let busy=true;
 const attempts:string[][]=[],interrupts:string[][]=[],probes:string[][]=[];
 const {manager,main,entries,finish,home,factory}=await setup(undefined,{
  async probe(thread,turn){if(!turn)return;probes.push([thread,turn]);if(busy)throw Error('Still running');},
  async releaseBackground(thread,turn){attempts.push([thread,turn]);if(busy)throw Error('Termination unconfirmed');},
  interrupt(entry,thread,turn){interrupts.push([thread,turn]);entry.options.onEvent({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'interrupted'}}});},
 });
 await manager.send(main.id,'Ask A to review the test report');
 const message=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:'Check this report',policy:'notify'},'ask') as AgentMessage;
 await expect.poll(()=>manager.getAgentMessage(message.id).state).toBe('running');
 const worker=entries.find(e=>e.text.includes('Check this report'))!,expected=[worker.thread,worker.turnId];
 if(!wasRunning)finish(worker);
 finish(entries[0]);
 expect(await manager.releaseCollaboration('message',message.id)).toBe('waiting');
 expect(interrupts).toEqual(wasRunning?[expected]:[]);
 expect(attempts).toEqual(wasRunning?[expected]:[]);
 await manager.close();
 const reopened=openStore(home),recovered=createSessionManager(reopened,async()=>(await readConfig(home)).config,factory,undefined,home);
 cleanup.push(async()=>{await recovered.close();reopened.close();});
 busy=false;
 expect(await recovered.releaseCollaboration('message',message.id)).toBe('released');
 expect(attempts).toEqual(wasRunning?[expected,expected]:[]);
 if(!wasRunning)expect(probes).toEqual([expected,expected]);
});
it('moves only the addressed inquiry from A to B after A acknowledges the stop, and delivers the original brief and correction to B',async()=>{
 const {manager,store,main,entries,finish,started}=await setup();
 const brief='核对移动端结算价格',correction='请 B 负责，并覆盖新客折扣';
 await manager.send(main.id,'请 A 核对移动端结算价格');
 const message=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:brief,policy:'notify'},'first') as AgentMessage;
 await expect.poll(()=>entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes(brief))?.text).toContain(brief);
 const a=entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes(brief))!;started(a);finish(entries[0]);
 await manager.send(main.id,'刚才给错人了，应该给 B，并覆盖新客折扣');
 const mainTurn=entries.filter(entry=>entry.thread===entries[0].thread).at(-1)!;
 const args={messageId:message.id,targetAgentId:'b',projectId:null,correction};
 const transfer=manager.callBoundTool(mainTurn.token,'mandala_reassign',args,'redirect');
 await expect.poll(()=>a.stopping).toBe(true);
 expect(store.listConversations().filter(chat=>chat.agentId==='b')).toHaveLength(0);
 finish(a,'interrupted');
 const receipt=await transfer as CollaborationHandoff;
 expect(receipt).toMatchObject({phase:'transferred',from:{conversationId:message.targetConversationId},to:{agentId:'b'}});
 expect(await manager.callBoundTool(mainTurn.token,'mandala_reassign',args,'retry')).toMatchObject({id:receipt.id});
 await expect.poll(()=>entries.some(e=>e.text.includes(brief)&&e.text.includes(correction)&&e.thread!==mainTurn.thread)).toBe(true);
 expect(store.listConversations().filter(chat=>chat.agentId==='b')).toHaveLength(1);
 expect(manager.getAgentMessage(message.id).replyState).toBe('parked');
 expect(manager.taskService.listTasks({userId:store.ownerUserId})).toEqual([]);
 expect(findCommand('mandala reassign')?.boundTool).toBe('mandala_reassign');
 expect(findCommand('mandala withdraw')?.boundTool).toBe('mandala_withdraw');
});
it('reassigns a tracked execution in its original Task and keeps the completed evidence in A’s history',async()=>{
 const {manager,store,main,entries,finish}=await setup();
 const root={userId:store.ownerUserId},criteria=[{id:'observable',text:'Return the reproduction result',checkRef:null}];
 await manager.send(main.id,'请 A 跟进支付回调，提交可复查结果');
 const token=entries[0].token;
 const goal=await manager.callBoundTool(token,'mandala_create',{goal:'支付回调',criteria,projectId:null},'goal') as {id:string};
 const first=await manager.callBoundTool(token,'mandala_delegate',{taskId:goal.id,targetAgentId:'a',projectId:null,request:'复核支付回调',criteria},'assign') as Run;
 await expect.poll(()=>entries.find(e=>e.thread!==entries[0].thread&&e.text.includes('复核支付回调'))?.text).toContain('复核支付回调');
 const a=entries.find(e=>e.thread!==entries[0].thread&&e.text.includes('复核支付回调'))!;
 a.options.onEvent({method:'item/completed',params:{threadId:a.thread,turnId:a.turnId,item:{type:'agentMessage',id:'result',phase:'final_answer',text:'已记录复核证据'}}});
 finish(a);finish(entries[0]);
 await expect.poll(()=>manager.taskService.getRun(root,first.id).state).toBe('succeeded');
 await manager.send(main.id,'这项工作接下来交给 B，把移动端纳入范围');
 const current=entries.filter(entry=>entry.thread===entries[0].thread).at(-1)!;
 const result=await manager.callBoundTool(current.token,'mandala_reassign',{executionId:first.executionId,targetAgentId:'b',projectId:null,correction:'把移动端纳入范围'},'redirect-task') as CollaborationHandoff;
 expect(result).toMatchObject({phase:'transferred',previousCompleted:true,to:{agentId:'b'}});
 const executions=manager.taskService.listExecutions(root,goal.id),old=executions.find(e=>e.id===first.executionId)!,next=executions.find(e=>e.agentId==='b')!;
 expect(next).toMatchObject({taskId:goal.id,conversationId:result.to?.conversationId,criteria});
 expect(old.supersededByExecutionId).toBe(next.id);
 expect(manager.taskService.listTasks(root)).toHaveLength(1);
 expect(store.listEvents(old.conversationId,0).some(e=>JSON.stringify(e.data).includes('已记录复核证据'))).toBe(true);
 expect(next.request).toContain('复核支付回调');expect(next.request).toContain('把移动端纳入范围');
});
it('preserves A when B is unavailable and denies a specialist the main chat’s withdrawal capability',async()=>{
 const {manager,store,main,entries,finish}=await setup();
 await manager.send(main.id,'请 A 核对网费');
 const original=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:'核对网费'},'charge') as AgentMessage;
 await expect.poll(()=>manager.getAgentMessage(original.id).state).toBe('running');
 const a=entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes('核对网费'))!;
 await expect(manager.callBoundTool(a.token,'mandala_withdraw',{messageId:original.id},'impersonation')).rejects.toMatchObject({status:403});
 finish(entries[0]);await manager.send(main.id,'应该让另外一位同事核对');
 const current=entries.filter(entry=>entry.thread===entries[0].thread).at(-1)!;
 await expect(manager.callBoundTool(current.token,'mandala_reassign',{messageId:original.id,targetAgentId:'unavailable',projectId:null,correction:'请复核'},'mistake')).rejects.toMatchObject({status:403});
 expect(a.stopping).toBeUndefined();expect(manager.getAgentMessage(original.id).state).toBe('running');
 expect(store.listConversations()).toHaveLength(2);
});
it.each(['message','execution'] as const)('rechecks the original Project before B receives a queued %s in a different Project',async(kind)=>{
 let hold=false,held:NativeTurn|undefined,release:()=>void=()=>{};
 const {home,store,manager,main,entries,finish}=await setup(async entry=>{
  if(hold){held=entry;await new Promise<void>(resolve=>{release=resolve;});}
 });
 const config=await readConfig(home);
 const projects=await Promise.all(['original','destination'].map(async id=>{
  const cwd=join(home,id);await mkdir(cwd);
  return {id,name:id,cwd,agentIds:id==='original'?['a','b']:['b'],resources:[],mcp:[],skills:[]};
 }));
 await writeConfig(home,{...config.config,projects},config.revision);
 await manager.send(main.id,'请 A 检查原项目需求');
 const token=entries[0].token,criteria=[{id:'ok',text:'Report findings',checkRef:null}],brief='Original project brief';
 let address:{messageId:string}|{executionId:string};
 if(kind==='message'){
  const first=await manager.callBoundTool(token,'message_ask',{targetAgentId:'a',targetProjectId:'original',text:brief,policy:'notify'},'first') as AgentMessage;
  address={messageId:first.id};
 }else{
  const task=await manager.callBoundTool(token,'mandala_create',{goal:brief,criteria,projectId:'original'},'goal') as {id:string};
  const first=await manager.callBoundTool(token,'mandala_delegate',{taskId:task.id,targetAgentId:'a',projectId:'original',request:brief,criteria},'first') as Run;
  address={executionId:first.executionId};
 }
 await expect.poll(()=>entries.find(e=>e.thread!==entries[0].thread&&e.text.includes(brief))?.text).toContain(brief);
 finish(entries.find(e=>e.thread!==entries[0].thread&&e.text.includes(brief))!);finish(entries[0]);
 await manager.send(main.id,'请 B 在目标项目接手');hold=true;
 try{
  const current=entries.filter(e=>e.thread===entries[0].thread).at(-1)!;
  const receipt=await manager.callBoundTool(current.token,'mandala_reassign',{...address,targetAgentId:'b',projectId:'destination',correction:'Use B’s directory'},'correct') as CollaborationHandoff;
  expect(receipt.phase).toBe('transferred');await expect.poll(()=>Boolean(held)).toBe(true);
  const latest=await readConfig(home);
  await writeConfig(home,{...latest.config,projects:latest.config.projects.map(p=>p.id==='original'?{...p,agentIds:['a']}:p)},latest.revision);
  hold=false;release();
  await expect.poll(()=>store.listEvents(receipt.to!.conversationId!,0).some(event=>event.kind==='error')||!!held?.text).toBe(true);
  expect(held?.text).toBe('');
 }finally{hold=false;release();}
});

it('respects a sharing restriction the user set on an upload',async()=>{
 const f=await setup(),{manager,entries,store,home}=f;
 const {refs:[file]}=await submitMaterials(f,[{name:'restricted.csv',bytes:Buffer.from('salary\n1')}]);
 const assets=createAssets(store,createAssetFiles(home)),owner={userId:store.ownerUserId};
 assets.setAccess(owner,file.assetId,{mode:'owner'},assets.getAuthorizedAsset(owner,file.assetId).revision);
 await expect(manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:'Check totals',sourceFiles:[file],policy:'notify'},'restricted')).rejects.toMatchObject({code:'inquiry_file_unavailable'});
});

it('hands a delegated Task executor the files Mandala selects and nothing else',async()=>{
 const f=await setup(),{manager,entries}=f,bytes=Buffer.from([80,75,3,4,1,2,3]);
 const {refs:[report,other]}=await submitMaterials(f,[{name:'report.xlsx',bytes},{name:'other.txt',bytes:Buffer.from('OTHER')}]);
 const criteria=[{id:'ok',text:'Return the totals',checkRef:null}];
 const goal=await manager.callBoundTool(entries[0].token,'mandala_create',{goal:'Summarize the report',criteria,projectId:null},'create') as {id:string};
 await expect(manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'a',projectId:null,request:'Summarize report.xlsx',criteria,sourceFiles:[{assetId:report.assetId,versionId:other.versionId}]},'bad')).rejects.toMatchObject({code:'inquiry_file_unavailable'});
 await manager.callBoundTool(entries[0].token,'mandala_delegate',{taskId:goal.id,targetAgentId:'a',projectId:null,request:'Summarize report.xlsx',criteria,sourceFiles:[report]},'start');
 await expect.poll(()=>entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes('Summarize report.xlsx'))).toBeTruthy();
 const worker=entries.find(entry=>entry.thread!==entries[0].thread&&entry.text.includes('Summarize report.xlsx'))!;
 const brief=worker.instructions+'\n'+worker.text;
 expect(brief).toContain(report.versionId);
 expect(brief).toContain('report.xlsx');
 for(const forbidden of [other.versionId,'other.txt','/attachments/'])expect(brief).not.toContain(forbidden);
 expect(await manager.callBoundTool(worker.token,'artifact_read',{...report,fileId:'0',byteOffset:0},'read')).toMatchObject({chunk:bytes.toString('base64')});
 await expect(manager.callBoundTool(worker.token,'artifact_read',{...other,fileId:'0'},'other')).rejects.toMatchObject({status:403});
});
