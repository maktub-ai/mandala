import {expect,it} from 'vitest';
import {mandalaDirectory,mandalaRoutingDirectory,mandalaTeamContext} from '../server/mandala-directory';
import {mandalaInstructions} from '../server/mandala';
import {validateConfig} from '../server/config';
import {COMMANDS} from '../cli/commands.mjs';
import {projectIcons} from '../shared/identity';
import type {Config,Conversation} from '../shared/types';
it('does not label legacy execution defaults as registered discovery sources',()=>{
 const directory=mandalaDirectory({version:2,projects:[],agents:[]});
 expect(directory.registeredRuntimes).toEqual([]);
 expect(mandalaDirectory({...config,runtimes:['claude']}).registeredRuntimes).toEqual(['claude']);
});
const config:Config={version:2,runtimes:['codex','gemini'],mandala:{agentId:'main',soul:'Preference',maxParallel:2},
 agents:[{id:'main',name:'Mandala',systemRole:'mandala',instructions:'PRIVATE',defaultCli:'codex',models:{},mcp:[],skills:[]},
 {id:'worker',name:'Researcher',instructions:'PRIVATE INSTRUCTIONS',defaultCli:'gemini',models:{gemini:'chosen'},mcp:[],skills:[],connectionIds:['c'],skillIds:['s'],runtime:{gemini:{env:{SECRET:'${PRIVATE_REFERENCE}'},args:['PRIVATE_ARG']}}}],
 projects:[{id:'p',name:'Research',cwd:'/project',agentIds:['worker'],resources:[{id:'r',label:'Private resource',kind:'local',location:'/PRIVATE_RESOURCE'}],mcp:[],skills:[],connectionIds:['override'],background:'PRIVATE BACKGROUND'}],
 connections:[{id:'c',name:'Research tool',transport:'http',url:'https://SECRET_URL',env:{SECRET:'${PRIVATE_REFERENCE}'}},{id:'override',name:'Research tool',transport:'stdio',command:'PRIVATE_COMMAND',args:['PRIVATE_ARG']}],
 skillLibrary:[{id:'s',name:'Research skill',path:'/PRIVATE_PATH',content:'PRIVATE CONTENT'}]};
it('reports explicit configuration metadata and effective bindings without exposing private definitions',()=>{
 const directory=mandalaDirectory(config);
 expect(directory.runtimes).toContainEqual({id:'gemini',enabled:true,availability:'unverified'});
 expect(directory.projects[0]).toMatchObject({id:'p',cwd:'/project',agentIds:['worker']});
 expect(directory.agents[0]).toMatchObject({id:'worker',models:{gemini:'chosen'},projectIds:['p']});
 expect(directory.bindings.find(b=>b.projectId==='p')).toMatchObject({agentId:'worker',mcp:[{name:'Research tool',source:'project',status:'unverified'}],skills:[{name:'Research skill',source:'agent',status:'unverified'}]});
 expect(directory.management.fields.agent).toContain('models');
 expect(directory.management.fields.project).toContain('agentIds');
 expect(directory.management.uiOnly).toContain('Mandala identity, soul, runtime/model and concurrency');
 expect(directory.commands).toEqual(COMMANDS.filter(c=>c.boundTool).map(c=>({name:c.name,fields:c.boundFields??[]})));
 expect(JSON.stringify(directory)).not.toMatch(/PRIVATE|SECRET/);
});
it('provides a bounded, current coordinator introduction without granting directory access',()=>{
 const many={...config,agents:[config.agents[0],...Array.from({length:100},(_,i)=>({...config.agents[1],id:'worker-'+i,name:'N'.repeat(2000)}))]};
 const text=mandalaInstructions(many,{agentId:'main',purpose:'mandala-main'} as Conversation);
 expect(text).toContain("user's system coordinator");expect(text).toContain('Before asking the user to restate');
 expect(text).toContain('MANDALA_DIRECTORY_SUMMARY_JSON');expect(text.length).toBeLessThan(16000);
 expect(text).not.toContain('PRIVATE');expect(text).toContain('metadata, never filesystem or memory access');
 config.agents[1].name='Renamed researcher';
 expect(mandalaInstructions(config,{agentId:'main'} as Conversation)).toContain('Renamed researcher');
});

it('routes primary-chat investigations to a suitable specialist before doing the work',()=>{
 const instructions=mandalaInstructions(config,{agentId:'main',purpose:'mandala-main'} as Conversation);
 expect(instructions).not.toContain('Complete one-off work in this chat, including hands-on investigation');
 expect(instructions).toMatch(/inline.*<mandala-turn-context>.*MANDALA_COLLABORATIONS_JSON.*MANDALA_TEAM_JSON/);
 expect(instructions).toContain('Match the business entity and the evidence');
 expect(instructions).toContain('{"query":"<business subject and evidence>"}');
 expect(instructions).toMatch(/Before starting hands-on work[^.]*mandala directory[^.]*available Agent[^.]*Project/);
 expect(instructions).toMatch(/use messages ask[^.]*one-off[^.]*without creating a Task/i);
 expect(instructions).toMatch(/mandala delegate[^.]*separate execution needs tracking/);
 expect(instructions).toMatch(/no suitable Agent[^.]*do the work yourself/i);
 expect(instructions).toContain('recipient is authorized to receive');
 expect(instructions).toContain('Return the result in this chat');
});

it('limits specialist routing to primary-chat hands-on work and honors explicit self-execution',()=>{
 const primary=mandalaInstructions(config,{agentId:'main',purpose:'mandala-main'} as Conversation);
 const execution=mandalaInstructions(config,{agentId:'main'} as Conversation);
 expect(primary).toContain('Answer simple conversational questions directly');
 expect(primary).toMatch(/explicitly asks you to do the work yourself[^.]*honor that choice/);
 expect(execution).not.toContain('Before starting hands-on work');
});

it('exposes configuration completeness and valid icons without exposing private content',()=>{
 const incomplete=mandalaDirectory({...config,projects:[{...config.projects[0],background:'  ',skills:[{name:'project-skill',path:'/PRIVATE_PACKAGE'}]}],agents:config.agents.map(a=>a.systemRole?a:{...a,instructions:'\n',skills:[{name:'module-skill',path:'/PRIVATE_PACKAGE'}]})});
 expect(incomplete.projects[0]).toMatchObject({icon:null,backgroundConfigured:false,directBindings:{skills:['project-skill'],mcp:[]}});
 expect(incomplete.agents[0]).toMatchObject({instructionsConfigured:false,directBindings:{skills:['module-skill'],mcp:[]}});
 expect(incomplete.management.projectIcons).toEqual(projectIcons);
 const configured=mandalaDirectory({...config,projects:[{...config.projects[0],icon:'database'}]});
 expect(configured.projects[0]).toMatchObject({icon:'database',backgroundConfigured:true});
 expect(configured.agents[0]).toMatchObject({instructionsConfigured:true});
 expect(JSON.stringify(incomplete)+JSON.stringify(configured)).not.toMatch(/PRIVATE|SECRET/);
});

it('directs current primary hands-on work to an authorized specialist before self-work, without requiring a Task',()=>{
 const primary=mandalaInstructions(config,{agentId:'main',purpose:'mandala-main'} as Conversation);
 expect(primary).toMatch(/Before starting hands-on work, use mandala directory/);
 expect(primary).toMatch(/messages ask for a one-off investigation without creating a Task/);
 expect(primary).toMatch(/If the user explicitly asks you to do the work yourself/);
 expect(primary).toMatch(/if no suitable Agent is available/);
 expect(mandalaInstructions(config,{agentId:'main',purpose:'mandala-background'} as Conversation))
   .not.toMatch(/Before starting hands-on work, use mandala directory/);
});

it('validates remit length and single-line plain text while retaining optional legacy shape',()=>{
 const a={version:2,projects:[],agents:[{id:'test',name:'Test',instructions:'',defaultCli:'codex',models:{},mcp:[],skills:[]}]} as const;
 expect(()=>validateConfig(a)).not.toThrow();
 for(const routingRemit of ['界'.repeat(201),'not\nplain',{}])expect(()=>validateConfig({...a,agents:[{...a.agents[0],routingRemit}]})).toThrow();
 expect(()=>validateConfig({...a,agents:[{...a.agents[0],routingRemit:'界'.repeat(200)}]})).not.toThrow();
});

it('ranks public remit evidence before opaque fillers, not by vendor or array order',()=>{
 const worker=config.agents[1], search='排查同步失败', remit='排查同步失败、诊断后台数据';
 const a={...worker,id:'alpha',name:'Opaque Alpha',defaultCli:'codex' as const,routingRemit:remit};
 const b={...worker,id:'beta',name:'Opaque Beta',routingRemit:'UI colors and typography'};
 const filler=Array.from({length:10},(_,i)=>({...worker,id:'filler'+i,name:'Filler '+i}));
 const wrong={...a,id:'wrong'}, temp={...a,id:'temp',temporary:true}, archived={...a,id:'archived',archivedAt:'yesterday'};
 const disabled={...a,id:'disabled',defaultCli:'claude' as const};
 const off={...a,id:'offline',runtime:{codex:{gateway:'unavailable' as const}}};
 const project={...config.projects[0],agentIds:[...filler,a,b,temp,archived,disabled,off].map(x=>x.id)};
 const input={query:search,projectId:project.id};
 const scoped={...config,projects:[project],agents:[config.agents[0],...filler,a,b,wrong,temp,archived,disabled,off]};
 const result=mandalaRoutingDirectory(scoped,input);
 expect(result.eligibleCount).toBe(12);
 expect(result.candidates[0]).toMatchObject({id:a.id,routingRemit:remit,evidence:'keyword_overlap',readiness:'unverified'});
 expect(JSON.stringify(result)).not.toMatch(/PRIVATE|SECRET|wrong|temp|archived|disabled|offline/);
 const reordered=mandalaRoutingDirectory({...scoped,agents:[...scoped.agents].reverse()},input);
 expect(reordered.candidates.map(x=>x.id)).toEqual(result.candidates.map(x=>x.id));
 const swapped=mandalaRoutingDirectory({...scoped,agents:scoped.agents.map(x=>x.id===a.id?{...x,routingRemit:b.routingRemit}:x.id===b.id?{...x,routingRemit:a.routingRemit}:x)},input);
 expect(swapped.candidates[0].id).toBe(b.id);
 const noMatch=mandalaRoutingDirectory(scoped,{...input,query:'snowboard'});
 expect(noMatch.candidates.length).toBeGreaterThan(0);
 expect(noMatch.candidates.every(x=>x.evidence==='no_keyword_overlap')).toBe(true);
 expect(()=>mandalaRoutingDirectory({...scoped,projects:[{...project,archivedAt:'yesterday'}]},input)).toThrow();
});

it('uses the public name for legacy specialists and respects an explicit remit instead',()=>{
 const worker={...config.agents[1],name:'Invoice reconciliation',instructions:'PRIVATE FIXTURE'};
 const candidates=(routingRemit?:string)=>mandalaRoutingDirectory({...config,agents:[{...worker,routingRemit}]},{query:'invoice',projectId:null}).candidates;
 expect(candidates()[0]).toMatchObject({routingRemit:null,evidence:'keyword_overlap'});
 expect(candidates('Payroll only')[0]).toMatchObject({routingRemit:'Payroll only',evidence:'no_keyword_overlap'});
});

it('distinguishes explicit unbound routing from an omitted Project filter',()=>{
 const agent={...config.agents[1],id:'unbound',routingRemit:'Database reconciliation'};
 const model={...config,agents:[...config.agents,agent]};
 const unbound=mandalaRoutingDirectory(model,{query:'Database',projectId:null});
 expect(unbound.scope).toBe('unbound');
 expect(unbound.candidates).toEqual(expect.arrayContaining([expect.objectContaining({id:'unbound',projectIds:[]}),expect.objectContaining({id:'worker',projectIds:[]})]));
 const discover=mandalaRoutingDirectory(model,{query:'Database'});
 expect(discover.scope).toBe('projects');
 expect(discover.candidates).toEqual([expect.objectContaining({id:'worker',projectIds:['p']})]);
});

it('shows the project that owns the requested evidence even with no published remit or exact Agent name',()=>{
 const project=config.projects[0], worker=config.agents[1];
 const candidates=Array.from({length:18},(_,index)=>({...worker,id:'filler-'+index,name:'Publications',skills:[],skillIds:[]}));
 const owner={...worker,id:'specialist',name:'Operations'};
 const scopes=Array.from({length:22},(_,index)=>({...project,id:'a-'+index,name:'Old quarterly files',agentIds:[owner.id]}));
 const reports={...project,id:'z',name:'ERP结算报表',agentIds:[owner.id]};
 const roster={...config,agents:[...candidates,owner],projects:[...scopes,reports,{...project,name:'Publications',agentIds:candidates.map(a=>a.id)}]};
 const query='请从ERP结算报表核对这个字段的下游用法';
 const search=mandalaRoutingDirectory(roster,{query});
 expect(search.candidates[0]).toMatchObject({id:owner.id,evidence:'keyword_overlap'});
 expect(search.candidates[0].projectIds).toContain(reports.id);
 const block=mandalaTeamContext(roster,query,1250);
 expect(Buffer.byteLength(block)).toBeLessThanOrEqual(1250);
 const data=JSON.parse(block.split('\n')[1]);
 expect(data.agents[0]).toMatchObject({id:owner.id,projects:expect.arrayContaining([{id:reports.id,name:reports.name}])});
 expect(data.truncated).toBe(true);
 expect(block).not.toMatch(/PRIVATE|SECRET|\/project/);
 expect(mandalaTeamContext(roster,query,20)).toBe('');
});

it('shows which public fields matched the business subject in the roster and routing search',()=>{
 const base={...config.agents[1],skills:[],skillIds:[],name:'Operations'};
 const ledger={...base,id:'ledger',routingRemit:'负责供应商验收台账'};
 const pipeline={...base,id:'pipeline',routingRemit:'维护夜间数据管道和仓表血缘'};
 const project={...config.projects[0],name:'Operations',skills:[],skillIds:[],agentIds:['pipeline','ledger']};
 const directory={...config,agents:[pipeline,ledger],projects:[project]};
 const query='帮我核一下这个供应商目前接入和工作簿的差异';
 const roster=JSON.parse(mandalaTeamContext(directory,query).split('\n')[1]);
 for(const rows of [roster.agents,mandalaRoutingDirectory(directory,{query}).candidates]){
  expect(rows[0]).toMatchObject({id:'ledger',matchedOn:['routingRemit']});
  expect(rows[1]).not.toHaveProperty('matchedOn');
 }
});

it('includes available unbound owners and their published remit in the live team without exposing private configuration',()=>{
 const owner={...config.agents[1],id:'unbound',name:'Specialist',routingRemit:'Handles <invoice> reconciliation'};
 const team={...config,agents:[config.agents[0],owner,{...owner,id:'retired',archivedAt:'yesterday'},{...owner,id:'temporary',temporary:true}]};
 const block=mandalaTeamContext(team,'invoice',2000);
 expect(block).not.toMatch(/<(?:invoice)>|PRIVATE|SECRET|retired|temporary/);
 expect(JSON.parse(block.split('\n')[1]).agents).toEqual([expect.objectContaining({id:owner.id,routingRemit:owner.routingRemit,projects:[]})]);
 expect(mandalaDirectory(team).agents.find(a=>a.id===owner.id)?.routingRemit).toBe(owner.routingRemit);
});

it('can discover an existing specialist by its enabled public Skill name',()=>{
 const base={...config.agents[1],name:'Module',routingRemit:undefined};
 const owner={...base,id:'z-owner'},other={...base,id:'a-other',disabledSkillIds:['s']};
 const team={...config,agents:[other,owner],projects:[],skillLibrary:[{...config.skillLibrary![0],name:'Ledger settlement'}]};
 const agents=JSON.parse(mandalaTeamContext(team,'ledger settlement',3200).split('\n')[1]).agents;
 expect(agents[0]).toMatchObject({id:'z-owner',skills:['Ledger settlement']});
 expect(agents[1].skills).toBeUndefined();
 const many={...config.agents[1],skills:Array.from({length:5},(_,i)=>({name:'Form '+i,path:'/private'}))};
 const bounded=JSON.parse(mandalaTeamContext({...config,agents:[many]},'Forms',3200).split('\n')[1]);
 expect(bounded).toMatchObject({truncated:true,agents:[{moreSkills:true}]});
});

it('keeps an explicitly named existing owner and Project-only Skill matches above a truncated shortlist',()=>{
 const base={...config.agents[1],name:'Writer',routingRemit:'Module owner',skills:[],skillIds:[]};
 const filler=Array.from({length:14},(_,index)=>({...base,id:'filler-'+index}));
 const named={...base,id:'z-owner',name:'North Team'};
 const scope={...config.projects[0],id:'evidence',name:'Intake',agentIds:[named.id],skillIds:['s']};
 const team={...config,agents:[...filler,named],projects:[scope,{...scope,id:'other',agentIds:filler.map(a=>a.id),disabledSkillIds:['s']}],
   skillLibrary:[{...config.skillLibrary![0],name:'Settlement export'}]};
 const skillQuery='Please check the settlement export';
 expect(mandalaRoutingDirectory(team,{query:skillQuery}).candidates[0].matchedOn).toEqual(['projectSkill']);
 expect(JSON.parse(mandalaTeamContext(team,skillQuery,1100).split('\n')[1]).agents[0].matchedOn).toEqual(['projectSkill']);
 for(const query of ['Please ask North Team about this','Which agent can check the settlement export?']){
  const candidates=mandalaRoutingDirectory(team,{query}).candidates;
  expect(candidates[0].id).toBe(named.id);
  const agents=JSON.parse(mandalaTeamContext(team,query,1500).split('\n')[1]).agents;
  expect(agents[0]).toMatchObject({id:named.id,projects:[{id:scope.id,name:scope.name,skills:['Settlement export']}]});
 }
});

it('preserves the best route in a tight budget and treats short Latin names as whole words',()=>{
 const worker=config.agents[1],owner={...worker,id:'owner',name:'资料中心',routingRemit:'audit evidence'};
 const misleading={...worker,id:'it',name:'IT',routingRemit:'Laptop setup'};
 const skill={name:'档'.repeat(90),path:'/PRIVATE_PATH'};
 const scopes=Array.from({length:4},(_,i)=>({...config.projects[0],id:'project-'+i,name:'项'.repeat(100),agentIds:['owner'],skills:[skill]}));
 const team={...config,agents:[misleading,owner],projects:scopes};
 const result=JSON.parse(mandalaTeamContext(team,'please audit evidence',500).split('\n')[1]);
 expect(result.agents[0]).toMatchObject({id:'owner',routingRemit:owner.routingRemit,moreProjects:true});
 expect(result.truncated).toBe(true);
 expect(mandalaRoutingDirectory(team,{query:'please audit evidence',projectId:null}).candidates[0].id).toBe('owner');
 expect(mandalaRoutingDirectory(team,{query:'ask IT',projectId:null}).candidates[0].id).toBe('it');
});

it('tells the coordinator when the team is still empty and keeps a default soul until the user writes one',()=>{
 const empty={...config,agents:config.agents.filter(agent=>agent.systemRole),mandala:{...config.mandala!,soul:''}} as Config;
 const text=mandalaInstructions(empty,{agentId:'main',purpose:'mandala-main'} as Conversation);
 expect(text).toContain('MANDALA_FIRST_USE_JSON: {"maintainedAgents":0');
 expect(text).toMatch(/never ask the user to set up Agents or Projects first/);
 expect(text).toContain('Calm, reliable chief of staff');
 expect(text).not.toContain('When introducing yourself');
 const custom=mandalaInstructions({...empty,mandala:{...empty.mandala!,soul:'Be terse.'}},{agentId:'main',purpose:'mandala-main'} as Conversation);
 expect(custom).toContain('"Be terse."');expect(custom).not.toContain('Calm, reliable chief of staff');
});
