import {afterEach,expect,it,vi} from 'vitest';
import {adoptRuntime,completeSetup} from '../src/onboarding';
import type {Config} from '../shared/types';

afterEach(()=>vi.unstubAllGlobals());
it.each(['codex','claude'] as const)('persists only the selected runtime on first adoption: %s',async cli=>{
 let config:Config={version:2,agents:[{id:'main',name:'Mandala',systemRole:'mandala',instructions:'',defaultCli:'codex',models:{},skills:[],mcp:[]}],projects:[]};
 vi.stubGlobal('fetch',async(_url:string,options:RequestInit)=>{
  if(options.method==='PUT')config=JSON.parse(options.body as string).config;
  return new Response(JSON.stringify({config,revision:'current'}));
 });
 const saved=await adoptRuntime(cli,false);
 expect(saved.config.runtimes).toEqual([cli]);
});
it('preserves explicit runtime registrations when adopting another',async()=>{
 let config:Config={version:2,agents:[],projects:[],runtimes:['omp']};
 vi.stubGlobal('fetch',async(_url:string,options:RequestInit)=>{
  if(options.method==='PUT')config=JSON.parse(options.body as string).config;
  return new Response(JSON.stringify({config,revision:'current'}));
 });
 expect((await adoptRuntime('claude',false)).config.runtimes).toEqual(['omp','claude']);
});
it('preserves a legacy executor runtime without registering unused fallback adapters',async()=>{
 let config:Config={version:2,projects:[],agents:[{id:'worker',name:'Worker',instructions:'',defaultCli:'codex',models:{},skills:[],mcp:[]}]};
 vi.stubGlobal('fetch',async(_url:string,options:RequestInit)=>{
  if(options.method==='PUT')config=JSON.parse(options.body as string).config;
  return new Response(JSON.stringify({config,revision:'current'}));
 });
 expect((await adoptRuntime('claude',false)).config.runtimes).toEqual(['codex','claude']);
});
it('keeps a legacy system executor when adding a different runtime',async()=>{
 let config:Config={version:2,agents:[],projects:[],system:{cli:'omp',model:'saved-model'}};
 vi.stubGlobal('fetch',async(_url:string,options:RequestInit)=>{
  if(options.method==='PUT')config=JSON.parse(options.body as string).config;
  return new Response(JSON.stringify({config,revision:'current'}));
 });
 const saved=await adoptRuntime('gemini',false);
 expect(saved.config.runtimes).toEqual(['omp','gemini']);
 expect(saved.config.system).toEqual({cli:'omp',model:'saved-model'});
});

it('first-use setup saves connected tools, both roles, memory, titles and memory language together',async()=>{
 let config:Config={version:2,projects:[],runtimes:['omp'],mandala:{agentId:'main',soul:'',maxParallel:3},
  agents:[{id:'main',name:'Mandala',systemRole:'mandala',instructions:'',defaultCli:'omp',models:{},skills:[],mcp:[]}],
  system:{cli:'omp',model:'saved-model',memory:{idleHours:4}}};
 const puts:string[]=[];
 vi.stubGlobal('fetch',async(url:string,options:RequestInit)=>{
  if(options.method==='PUT'){
   puts.push(new URL(url,'http://x').pathname);
   const body=JSON.parse(options.body as string);
   if(body.config)config=body.config;
   else config={...config,agents:config.agents.map(agent=>agent.id==='main'?{...agent,defaultCli:body.settings.cli}:agent)};
  }
  return new Response(JSON.stringify({config,revision:'current'}));
 });
 const saved=await completeSetup({runtimes:['claude','codex'],mandala:'claude',system:'codex',memory:false,titles:true,language:'zh-CN'});
 expect(saved.config.runtimes).toEqual(['omp','claude','codex']);
 expect(saved.config.system).toEqual({cli:'codex',automaticTitles:true,memory:{idleHours:4,language:'zh-CN',request:{generate:false,read:false}}});
 expect(saved.config.agents[0].defaultCli).toBe('claude');
 expect(puts).toEqual(['/api/config','/api/mandala']);
});
it('keeps the saved system model when the system tool does not change',async()=>{
 let config:Config={version:2,projects:[],agents:[],runtimes:['codex'],system:{cli:'codex',model:'light'}};
 vi.stubGlobal('fetch',async(_url:string,options:RequestInit)=>{
  if(options.method==='PUT')config=JSON.parse(options.body as string).config;
  return new Response(JSON.stringify({config,revision:'current'}));
 });
 const saved=await completeSetup({runtimes:['codex'],mandala:'codex',system:'codex',memory:true,titles:false});
 expect(saved.config.system).toMatchObject({cli:'codex',model:'light',automaticTitles:false,memory:{request:{generate:true,read:true}}});
});
