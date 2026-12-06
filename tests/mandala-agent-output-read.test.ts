import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import type {AgentMessage} from '../shared/agent-messages';
import type {CodexClient,CodexOptions} from '../server/codex';
import {readConfig,writeConfig} from '../server/config';
import {ensureMandalaConversation} from '../server/mandala';
import {createSessionManager} from '../server/sessions';
import {openStore} from '../server/store';
import {businessCliContext} from './business-cli-context';
import {ensureConfiguredMandala} from './configured-mandala';
import {createAssetFiles} from '../server/asset-files';
import {createAssets} from '../server/assets';
import {deliveredOutputRoots} from '../server/delivered-outputs';
import {createHttpServer} from '../server/http';
import {Readable} from 'node:stream';

type NativeTurn={options:CodexOptions;thread:string;turnId:string;token:string;text:string;instructions:string};
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
async function setup(){
 const home=await mkdtemp(join(tmpdir(),'mandala-output-read-')),store=openStore(home);
 const first=await ensureConfiguredMandala(home);
 await writeConfig(home,{...first.config,agents:[...first.config.agents,{id:'a',name:'A',instructions:'Check',defaultCli:'codex' as const,models:{},skills:[],mcp:[]}]},first.revision);
 const entries:NativeTurn[]=[];
 const factory=async(options:CodexOptions):Promise<CodexClient>=>{
  const entry:NativeTurn={options,thread:'native-'+entries.length,turnId:'turn-'+entries.length,token:'',text:'',instructions:''};
  entries.push(entry);
  const bind=(instructions?:string)=>{entry.instructions=instructions??'';entry.token=businessCliContext(instructions).token;};
  return {getStatus:async()=>({status:'ready',version:'fixture'}),listModels:async()=>[],
   startThread:async input=>{bind(input.instructions);return entry.thread;},
   resumeThread:async(id,_model,instructions)=>{entry.thread=id;bind(instructions);},forkThread:async()=>entry.thread,
   startTurn:async(_id,text)=>{entry.text=text;return entry.turnId;},assertReloadable:async()=>{},
   interrupt:async()=>{},replyApproval(){},close(){}};
 };
 const manager=createSessionManager(store,async()=>(await readConfig(home)).config,factory,undefined,home);
 cleanup.push(async()=>{await manager.close();store.close();await rm(home,{recursive:true,force:true});});
 const main=ensureMandalaConversation(store,(await readConfig(home)).config);
 const finish=(entry:NativeTurn)=>entry.options.onEvent({method:'turn/completed',params:{threadId:entry.thread,turn:{id:entry.turnId,status:'completed'}}});
 return {home,manager,store,main,entries,finish};
}

it('lets Mandala read a file an Agent created while answering its inquiry',async()=>{
 const {home,manager,store,main,entries,finish}=await setup();
 await manager.send(main.id,'Ask A for a report');
 const sent=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:'Write the report',policy:'notify'},'ask') as AgentMessage;
 await expect.poll(()=>entries.find(entry=>entry.text.includes('Write the report'))).toBeTruthy();
 const worker=entries.find(entry=>entry.text.includes('Write the report'))!;
 const invocation=store.database.prepare('SELECT invocation_id AS id FROM file_execution_scopes WHERE conversation_id=?').get(sent.targetConversationId)!.id as string;
 await writeFile(join(home,'outputs','conversations',sent.targetConversationId,invocation,'report.txt'),'REPORT BODY');
 const out=await manager.callBoundTool(worker.token,'artifact_publish',{title:'Report',files:[{path:'report.txt'}]},'publish') as {asset:{id:string};version:{id:string}};
 worker.options.onEvent({method:'item/completed',params:{threadId:worker.thread,turnId:worker.turnId,item:{id:'r',type:'agentMessage',phase:'final_answer',text:'Done, see Report'}}});
 finish(worker);finish(entries[0]);
 await manager.send(main.id,'Show me what A wrote');
 await expect.poll(()=>entries.find(entry=>entry.text.includes('Show me what A wrote'))).toBeTruthy();
 const next=entries.find(entry=>entry.text.includes('Show me what A wrote'))!;
 expect(await manager.callBoundTool(next.token,'artifact_read',{assetId:out.asset.id,versionId:out.version.id,fileId:'0'},'read')).toMatchObject({text:'REPORT BODY'});
 const ref={assetId:out.asset.id,versionId:out.version.id,fileId:'0'};
 expect(await manager.callBoundTool(next.token,'artifact_read',{...ref,byteOffset:0},'download')).toMatchObject({chunk:Buffer.from('REPORT BODY').toString('base64')});
 // A sharing policy the user sets on the file still applies to Mandala.
 const assets=createAssets(store,createAssetFiles(home)),owner={userId:store.ownerUserId};
 assets.setAccess(owner,out.asset.id,{mode:'owner'},assets.getAuthorizedAsset(owner,out.asset.id).revision);
 await expect(manager.callBoundTool(next.token,'artifact_read',ref,'restricted')).rejects.toMatchObject({status:403});
});

it('shows the user the files an Agent delivered to Mandala, as links and as openable local paths',async()=>{
 const {home,manager,store,main,entries,finish}=await setup();
 await manager.send(main.id,'Ask A for a report');
 const sent=await manager.callBoundTool(entries[0].token,'message_ask',{targetAgentId:'a',targetProjectId:null,text:'Write the report',policy:'notify'},'ask') as AgentMessage;
 await expect.poll(()=>entries.find(entry=>entry.text.includes('Write the report'))).toBeTruthy();
 const worker=entries.find(entry=>entry.text.includes('Write the report'))!;
 const invocation=store.database.prepare('SELECT invocation_id AS id FROM file_execution_scopes WHERE conversation_id=?').get(sent.targetConversationId)!.id as string;
 const folder=join(home,'outputs','conversations',sent.targetConversationId,invocation),path=join(folder,'report.docx');
 await writeFile(path,Buffer.from([0x50,0x4b,0x03,0x04,0,0xff]));
 const out=await manager.callBoundTool(worker.token,'artifact_publish',{title:'Report',files:[{path:'report.docx'}]},'publish') as {asset:{id:string};version:{id:string}};
 finish(worker);
 // The Agent's file belongs to the whole Mandala chat, so any later Mandala reply can link it by name.
 await expect.poll(async()=>(await manager.listReferenceSummary(main.id,true)).documents.map(doc=>doc.assetId)).toContain(out.asset.id);
 const delivered=(await manager.listReferenceSummary(main.id,true)).documents.find(doc=>doc.assetId===out.asset.id)!;
 expect(delivered).toMatchObject({relations:['output'],files:[{name:'report.docx',fileId:'0'}]});
 expect(delivered.runId).toBeUndefined();
 // An unrelated chat does not receive it.
 const other=await manager.create('','');
 expect((await manager.listReferenceSummary(other.id,true)).documents).toEqual([]);
 expect(deliveredOutputRoots(home,store,main.id)).toContain(folder);
 expect(deliveredOutputRoots(home,store,other.id)).not.toContain(folder);
 // A local path Mandala relays is clickable and opens in the chat that asked.
 store.appendEvent(main.id,'text',{itemId:'relay',text:`A wrote [the report](<${path}>)`});
 const server=createHttpServer({requireIdentity:false,home,store,manager});
 const call=(id:string,action:string,data:object)=>new Promise<{status:number;body:string}>(done=>{
  let status=0;
  const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]),{url:`/api/conversations/${id}/${action}`,method:'POST',headers:{host:'127.0.0.1',origin:'http://127.0.0.1','content-type':'application/json'}});
  server.emit('request',req,{writeHead(code:number){status=code;},end(body:string){done({status,body});}});
 });
 try{
  const resolved=await call(main.id,'local-files/resolve',{hrefs:[path]});
  expect(resolved.status).toBe(200);expect(JSON.parse(resolved.body).hrefs).toEqual([path]);
  const read=await call(main.id,'local-file',{href:path});
  expect(read.status).toBe(200);expect(JSON.parse(read.body)).toMatchObject({name:'report.docx',binary:true});
 }finally{server.close();}
});
