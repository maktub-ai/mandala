import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { openStore } from '../server/store';
import { createSessionManager } from '../server/sessions';
import { createHttpServer } from '../server/http';
import { openLocalFile } from '../server/local-file-open';
import { DomainError } from '../shared/workspace-contracts';
vi.mock('../server/local-file-open',()=>({openLocalFile:vi.fn(async()=>{})}));
afterEach(()=>vi.clearAllMocks());

it('opens only authorized chat or workspace files and serves HTML with an opaque script sandbox',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'chat-file-open-'))),store=openStore(home);
 const manager=createSessionManager(store,async()=>({runtimes:['codex','omp'],version:2,projects:[],agents:[]}),undefined,undefined,home);
 const server=createHttpServer({requireIdentity:false,home,store,manager});
 const call=(id:string,action:string,data:object={},method='POST',origin='http://127.0.0.1')=>new Promise<{status:number;headers:Record<string,string>;body:string}>(done=>{
  let status=0,headers:Record<string,string>={};
  const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]),{url:`/api/conversations/${id}/${action}`,method,headers:{host:'127.0.0.1',origin,'content-type':'application/json'}});
  server.emit('request',req,{writeHead(code:number,value:Record<string,string>){status=code;headers=value;},end(body:string){done({status,headers,body});}});
 });
 try{
  const chat=await manager.create('','',undefined,'codex',{cwd:home}),other=await manager.create('','');
  const path=join(home,'report one.html'),html='<h1>Report</h1><script>document.title="Ready"</script>';
  await writeFile(path,html);await writeFile(join(home,'.env'),'secret');await symlink(join(home,'.env'),join(home,'shortcut.html'));
  expect((await call(chat.id,'local-file/open',{href:path})).status).toBe(403);
  store.appendEvent(chat.id,'text',{itemId:'report',text:`[Report](<${path}>)`});
  expect((await call(other.id,'local-file/open',{href:path})).status).toBe(403);
  expect((await call(chat.id,'local-file/open',{href:path},'POST','https://foreign.example')).status).toBe(403);
  expect(openLocalFile).not.toHaveBeenCalled();
  expect((await call(chat.id,'local-file/open',{href:path})).status).toBe(200);
  expect(openLocalFile).toHaveBeenLastCalledWith(path);
  expect((await call(chat.id,'workspace-file/open',{path:'report one.html'})).status).toBe(200);
  expect(openLocalFile).toHaveBeenLastCalledWith(path);
  vi.mocked(openLocalFile).mockClear();
  for(const path of ['../outside.html','.env','shortcut.html','missing.html'])expect((await call(chat.id,'workspace-file/open',{path})).status).toBeGreaterThanOrEqual(400);
  expect(openLocalFile).not.toHaveBeenCalled();
  for(const action of ['local-file/preview?href='+encodeURIComponent(path),'workspace-file/preview?path=report%20one.html']){
   const result=await call(chat.id,action,{},'GET');
   expect(result.status).toBe(200);expect(result.body).toBe(html);
   expect(result.headers['Content-Type']).toBe('text/html; charset=utf-8');
   expect(result.headers['Content-Security-Policy']).toContain('sandbox allow-scripts;');
   expect(result.headers['Content-Security-Policy']).toContain("connect-src 'none'");
   expect(result.headers['Content-Security-Policy']).not.toContain('allow-same-origin');
  }
  expect((await call(other.id,'local-file/preview?href='+encodeURIComponent(path),{},'GET')).status).toBe(403);
  const pdf=join(home,'report.pdf'), pdfUrl='local-file/media?href='+encodeURIComponent(pdf);
  await writeFile(pdf,'%PDF-1.4\nfixture');
  expect((await call(chat.id,pdfUrl,{},'GET')).status).toBe(403);
  store.appendEvent(chat.id,'text',{itemId:'pdf',text:`[PDF](<${pdf}>)`});
  const response=await call(chat.id,pdfUrl,{},'GET');
  expect(response.status).toBe(200);expect(response.headers['Content-Type']).toBe('application/pdf');
  expect((await call(other.id,pdfUrl,{},'GET')).status).toBe(403);
  await writeFile(pdf,'plain text');
  expect((await call(chat.id,pdfUrl,{},'GET')).status).toBe(415);
  const original=manager.authorizeConversationRead.bind(manager);let checks=0;
  const revoke=vi.spyOn(manager,'authorizeConversationRead').mockImplementation(id=>{original(id);if(++checks===2)throw new DomainError('forbidden',403,'Access revoked');});
  expect((await call(chat.id,'local-file/open',{href:path})).status).toBe(403);
  expect(openLocalFile).not.toHaveBeenCalled();revoke.mockRestore();
  vi.mocked(openLocalFile).mockRejectedValueOnce(new DomainError('local_open_failed',503,'Application unavailable'));
  expect((await call(chat.id,'local-file/open',{href:path})).status).toBe(503);
 }finally{await manager.close();store.close();server.close();await rm(home,{recursive:true,force:true});}
});

it('opens a linked binary file in its default app instead of failing as an unpreviewable format',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'chat-binary-open-'))),store=openStore(home);
 const manager=createSessionManager(store,async()=>({runtimes:['codex','omp'],version:2,projects:[],agents:[]}),undefined,undefined,home);
 const server=createHttpServer({requireIdentity:false,home,store,manager});
 const call=(id:string,action:string,data:object={})=>new Promise<{status:number;body:string}>(done=>{
  let status=0;
  const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]),{url:`/api/conversations/${id}/${action}`,method:'POST',headers:{host:'127.0.0.1',origin:'http://127.0.0.1','content-type':'application/json'}});
  server.emit('request',req,{writeHead(code:number){status=code;},end(body:string){done({status,body});}});
 });
 try{
  const chat=await manager.create('','',undefined,'codex',{cwd:home});
  const sheet=join(home,'budget.xlsx');await writeFile(sheet,Buffer.from([0x50,0x4b,0x03,0x04,0,0,0xff,0x00]));
  store.appendEvent(chat.id,'text',{itemId:'sheet',text:`[Budget](<${sheet}>)`});
  const read=await call(chat.id,'local-file',{href:sheet});
  expect(read.status).toBe(200);expect(JSON.parse(read.body)).toMatchObject({name:'budget.xlsx',path:sheet,text:'',binary:true});
  expect((await call(chat.id,'local-file/open',{href:sheet})).status).toBe(200);
  expect(openLocalFile).toHaveBeenLastCalledWith(sheet);
  expect((await call(chat.id,'workspace-file/open',{path:'budget.xlsx'})).status).toBe(200);
  expect(openLocalFile).toHaveBeenLastCalledWith(sheet);
 }finally{await manager.close();store.close();server.close();await rm(home,{recursive:true,force:true});}
});

it('makes every linked file the chat can open clickable, including absolute paths elsewhere and ~ paths',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'chat-link-scope-'))),elsewhere=await realpath(await mkdtemp(join(tmpdir(),'chat-link-elsewhere-'))),store=openStore(home);
 const manager=createSessionManager(store,async()=>({runtimes:['codex','omp'],version:2,projects:[],agents:[]}),undefined,undefined,home);
 const server=createHttpServer({requireIdentity:false,home,store,manager});
 const call=(id:string,action:string,data:object={},method='POST')=>new Promise<{status:number;body:string}>(done=>{
  let status=0;
  const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]),{url:`/api/conversations/${id}/${action}`,method,headers:{host:'127.0.0.1',origin:'http://127.0.0.1','content-type':'application/json'}});
  server.emit('request',req,{writeHead(code:number){status=code;},end(body:string|Buffer){done({status,body:String(body??'')});}});
 });
 const previousHome=process.env.HOME;process.env.HOME=elsewhere;
 try{
  const chat=await manager.create('','',undefined,'codex',{cwd:home});
  const notes=join(elsewhere,'notes.md'),pdf=join(elsewhere,'deck.pdf'),secret=join(elsewhere,'.env');
  await writeFile(notes,'# Notes');await writeFile(pdf,'%PDF-1.4\nfixture');await writeFile(secret,'SECRET=1');
  store.appendEvent(chat.id,'text',{itemId:'links',text:`See \`${notes}\`, [deck](<${pdf}>), \`~/notes.md\` and [env](<${secret}>)`});
  const resolved=await call(chat.id,'local-files/resolve',{hrefs:[notes,pdf,'~/notes.md',secret]});
  expect(JSON.parse(resolved.body).hrefs).toEqual([notes,pdf,'~/notes.md']);
  expect(JSON.parse((await call(chat.id,'local-file',{href:'~/notes.md'})).body)).toMatchObject({text:'# Notes',path:notes});
  expect((await call(chat.id,'local-file/media?href='+encodeURIComponent(pdf),{},'GET')).status).toBe(200);
  expect((await call(chat.id,'local-file/open',{href:'~/notes.md'})).status).toBe(200);
  expect(openLocalFile).toHaveBeenLastCalledWith(notes);
  expect((await call(chat.id,'local-file',{href:secret})).status).toBe(403);
 }finally{process.env.HOME=previousHome;await manager.close();store.close();server.close();await rm(home,{recursive:true,force:true});await rm(elsewhere,{recursive:true,force:true});}
});
