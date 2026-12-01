import {COMMANDS} from '../cli/commands.mjs';
import {linkedCapabilities} from '../shared/catalog';
import {managedChangeFields} from '../shared/mandala-coordination';
import {projectIcons} from '../shared/identity';
import {effectiveRuntime,enabledRuntimes,runtimeIds} from '../shared/runtimes';
import type {Agent,Config,Project} from '../shared/types';
import {resolveCapabilities} from './capabilities';
import {DomainError} from '../shared/workspace-contracts';

// Configuration metadata only. Do not serialize owners, capability definitions or native settings.
export function mandalaDirectory(config:Config) {
 const enabled=enabledRuntimes(config),executors=config.agents.filter(a=>!a.systemRole);
 const references=(owner:Agent|Project)=>({connectionIds:owner.connectionIds??[],skillIds:owner.skillIds??[],disabledConnectionIds:owner.disabledConnectionIds??[],disabledSkillIds:owner.disabledSkillIds??[],directBindings:{skills:owner.skills.map(s=>s.name),mcp:owner.mcp.map(m=>m.name)}});
 const bindings=config.agents.flatMap(agent=>[undefined,...config.projects.filter(p=>p.agentIds.includes(agent.id))].map(project=>{
  const resolved=resolveCapabilities({...project,...(project?linkedCapabilities(config,project):{mcp:[],skills:[]})} as Project,{...agent,...linkedCapabilities(config,agent)},{mcp:[],skills:[]});
  const metadata=(items:typeof resolved.mcp|typeof resolved.skills)=>items.map(({name,source,status})=>({name,source,status}));
  return {agentId:agent.id,projectId:project?.id??null,mcp:metadata(resolved.mcp),skills:metadata(resolved.skills)};
 }));
 const coordinator=config.agents.find(a=>a.id===config.mandala?.agentId&&a.systemRole==='mandala');
 return {
  registeredRuntimes:[...(config.runtimes??[])],
  runtimes:runtimeIds.map(id=>({id,enabled:config.runtimes?.includes(id)??false,availability:'unverified' as const})),
  coordinator:coordinator?{id:coordinator.id,name:coordinator.name,cli:coordinator.defaultCli,models:coordinator.models,maxParallel:config.mandala!.maxParallel}:null,
  projects:config.projects.map(p=>({id:p.id,name:p.name,icon:p.icon??null,emoji:p.emoji??null,backgroundConfigured:!!p.background?.trim(),cwd:p.cwd,workspaces:(p.workspaces??[]).map(w=>({id:w.id,name:w.name,cwd:w.cwd})),agentIds:p.agentIds,available:!p.archivedAt,...references(p)})),
  agents:executors.map(a=>({id:a.id,name:a.name,routingRemit:a.routingRemit?.trim()||null,instructionsConfigured:!!a.instructions.trim(),cli:a.defaultCli,models:a.models,maxParallel:a.maxParallel??3,temporary:a.temporary??false,available:!a.archivedAt&&enabled.includes(a.defaultCli),projectIds:config.projects.filter(p=>p.agentIds.includes(a.id)).map(p=>p.id),...references(a)})),
  connections:(config.connections??[]).map(c=>({id:c.id,name:c.name,transport:c.transport,state:'configured' as const})),
  skills:(config.skillLibrary??[]).map(s=>({id:s.id,name:s.name,available:!s.unavailable})),
  bindings,
  commands:COMMANDS.filter(c=>c.boundTool).map(c=>({name:c.name,fields:c.boundFields??[]})),
  management:{command:'mandala configure',fields:managedChangeFields,actions:{agent:['create','update','archive','promote'],project:['create','update','archive']},
   projectIcons,
   createRequired:{agent:['id','name','instructions','defaultCli','models','mcp','skills'],project:['id','name','cwd','agentIds','resources','mcp','skills']},
   example:{change:{kind:'agent',action:'update',id:'<agent-id>',values:{name:'<new name>'}},mode:'direct'},
   uiOnly:['Mandala identity, soul, runtime/model and concurrency','Enabled runtimes and global runtime defaults','Global system tasks, memory generation/reading preferences and response style','Agent routing remits (owner Settings only)','Direct global connection editing/removal and library installation/removal','Native runtime login and credentials'],
   policy:'Direct requires an explicit request in the current human turn. Proactive changes require propose and human approval; promotion always requires approval. Delete means archive. System identity remains protected.'},
  limits:'This full directory uses configuration order. For routing, query by the business subject and evidence. Directory paths and memberships are metadata, never filesystem or memory access. Bindings are configured selections, not live tool health; native tool inventory and login are unverified. Command inventory is the bound CLI schema, not an access grant: consult invocation availability and each command ACL. No raw config, secrets, private instructions, memory, messages or resource contents are returned. Use the exact current invocation launcher and --help; config get/put are not bound tools.',
 };
}

export function mandalaDirectorySummary(config:Config) {
 const agents=config.agents.filter(a=>!a.systemRole&&!a.archivedAt),projects=config.projects.filter(p=>!p.archivedAt);
 return {enabledRuntimes:[...(config.runtimes??[])],registeredRuntimes:[...(config.runtimes??[])],agentCount:agents.length,projectCount:projects.length,
  agents:agents.slice(0,10).map(a=>({id:a.id,name:a.name.slice(0,80),cli:a.defaultCli})),
  projects:projects.slice(0,10).map(p=>({id:p.id,name:p.name.slice(0,120)})),
  truncated:agents.length>10||projects.length>10,refresh:'mandala directory'};
}

const routingTokens=(value:string)=>{
 const tokens=new Set<string>();
 const normalized=value.normalize('NFKC').toLowerCase().replace(/(\p{Script=Han}+)/gu,' $1 ');
 for(const match of normalized.matchAll(/[\p{L}\p{N}]+/gu)){
  const word=match[0];
  if(/\p{Script=Han}/u.test(word)){
   const chars=Array.from(word);
   if(chars.length===1)tokens.add(word);
   for(let i=1;i<chars.length;i++)tokens.add(chars[i-1]+chars[i]);
  }else if(word.length>1)tokens.add(word);
 }
 return tokens;
};

export function isRoutingSpecialist(config:Config,agent:Agent,runtimes=enabledRuntimes(config)) {
 return !agent.systemRole&&agent.id!==config.mandala?.agentId&&!agent.temporary&&!agent.archivedAt&&
  runtimes.includes(agent.defaultCli)&&
  effectiveRuntime(agent.defaultCli,agent.runtime,config.runtimeDefaults).gateway!=='unavailable';
}

// Only use information already published in the directory. In particular, a missing remit
// never falls back to summarizing the Agent's private instructions or its Project background.
function rankedSpecialists(config:Config,query:string,projects:Project[],includeUnbound:boolean){
 const normalized=query.normalize('NFKC').toLowerCase(),tokens=routingTokens(normalized);
 const runtimes=enabledRuntimes(config);
 const words=(text:string)=>' '+text.replace(/(\p{Script=Han}+)/gu,' $1 ').replace(/[^\p{L}\p{N}]+/gu,' ').trim()+' ';
 const queryWords=words(normalized);
 const overlap=(value:string)=>[...routingTokens(value)].filter(token=>tokens.has(token)).length;
 const byId=(a:{id:string},b:{id:string})=>a.id<b.id?-1:a.id>b.id?1:0;
 const library=new Map(config.skillLibrary?.filter(skill=>!skill.unavailable).map(skill=>[skill.id,skill.name]));
 const rankedSkills=(owner:Project|Agent)=>{
  const assigned=(owner.skillIds??[]).filter(id=>!owner.disabledSkillIds?.includes(id)).map(id=>library.get(id));
  const names=new Set([...owner.skills.map(skill=>skill.name),...assigned].filter((name):name is string=>!!name));
  return [...names].map(name=>({name:name.slice(0,100),score:overlap(name)})).sort((a,b)=>b.score-a.score);
 };
 const memberships=new Map<string,{id:string;name:string;score:number;nameMatch:boolean;skillMatch:boolean;skills?:string[];moreSkills?:true}[]>();
 for(const project of projects){
  const name=project.name.slice(0,120),skills=rankedSkills(project);
  const nameScore=overlap(name),skillScore=skills[0]?.score??0;
  const entry={id:project.id,name,score:Math.max(nameScore,skillScore),nameMatch:nameScore>0,skillMatch:skillScore>0,
   ...(skills.length?{skills:skills.slice(0,3).map(skill=>skill.name)}:{}),...(skills.length>3?{moreSkills:true as const}:{})};
  for(const agentId of project.agentIds){
   const list=memberships.get(agentId);
   if(list)list.push(entry);else memberships.set(agentId,[entry]);
  }
 }
 return config.agents.flatMap(agent=>{
  if(!isRoutingSpecialist(config,agent,runtimes))return [];
  const memberProjects=memberships.get(agent.id)??[];
  if(!includeUnbound&&!memberProjects.length)return [];
  memberProjects.sort((a,b)=>b.score-a.score||byId(a,b));
  const name=agent.name.slice(0,120),routingRemit=agent.routingRemit?.trim()||null;
  const skills=rankedSkills(agent);
  const normalizedName=name.normalize('NFKC').toLowerCase().trim();
  const named=!!normalizedName&&(normalized.trim()===normalizedName||
   (/^\p{Script=Han}+$/u.test(normalizedName)?normalizedName.length>1&&normalized.includes(normalizedName):
    !!words(normalizedName).trim()&&queryWords.includes(words(normalizedName))));
  const ownerScore=overlap(routingRemit??name);
  const score=Math.max(ownerScore,memberProjects[0]?.score??0,skills[0]?.score??0);
  const matchedOn=[
   ...(named||(!routingRemit&&ownerScore)?['name']:[]),
   ...(routingRemit&&ownerScore?['routingRemit']:[]),
   ...(memberProjects.some(project=>project.nameMatch)?['memberProject']:[]),
   ...(memberProjects.some(project=>project.skillMatch)?['projectSkill']:[]),
   ...(skills[0]?.score?['agentSkill']:[]),
  ];
  return [{id:agent.id,name,routingRemit,projects:memberProjects,skills,named,ownerScore,score,matchedOn}];
 }).sort((a,b)=>Number(b.named)-Number(a.named)||b.score-a.score||b.ownerScore-a.ownerScore||
  Number(!!b.routingRemit)-Number(!!a.routingRemit)||byId(a,b));
}

/** Current public roster for a human turn. Rank for recall, then let the coordinator judge ownership by meaning. */
export function mandalaTeamContext(config:Config,query:string,maxBytes=4096){
 if(maxBytes<=0)return '';
 const ranked=rankedSpecialists(config,query,config.projects.filter(project=>!project.archivedAt),true);
 if(!ranked.length)return '';
 const excerpt=(text:string,limit:number)=>text.length<=limit?text:text.slice(0,limit-1)+'…';
 const row=({id,name,routingRemit,projects,skills,matchedOn}:typeof ranked[number],compact:boolean)=>{
  const projectCount=compact?1:4;
  return {id,name:compact?excerpt(name,40):name,routingRemit:compact&&routingRemit?excerpt(routingRemit,80):routingRemit,
   ...(matchedOn.length?{matchedOn}:{}),
   projects:projects.slice(0,projectCount).map(({id,name,skills,moreSkills})=>({id,name:compact?excerpt(name,32):name,...(!compact&&skills?{skills}:{}),...(moreSkills?{moreSkills}:{})})),
   ...(projects.length>projectCount?{moreProjects:true}:{}),
   ...(skills.length>3?{moreSkills:true}:{}),
   ...(!compact&&skills.length?{skills:skills.slice(0,3).map(skill=>skill.name)}:{})};
 };
 const selected:ReturnType<typeof row>[]=[];
 let shortened=false;
 const encode=()=> 'MANDALA_TEAM_JSON:\n'+JSON.stringify({agents:selected,eligibleCount:ranked.length,
  truncated:shortened||selected.length<ranked.length||selected.some(agent=>agent.moreProjects||agent.moreSkills||agent.projects.some(p=>p.moreSkills))}).replaceAll('<','\\u003c');
 for(const candidate of ranked.slice(0,12)){
  selected.push(row(candidate,false));
  if(Buffer.byteLength(encode())<=maxBytes)continue;
  shortened=true;
  selected[selected.length-1]=row(candidate,true);
  if(Buffer.byteLength(encode())>maxBytes){selected.pop();break;}
 }
 return selected.length?encode():'';
}

export function mandalaRoutingDirectory(config:Config,input:{query?:unknown;projectId?:unknown}) {
 const {query,projectId}=input;
 if(typeof query!=='string'||!query.trim()||query.length>200||/[\p{Cc}\p{Zl}\p{Zp}]/u.test(query)||
    projectId!=null&&(typeof projectId!=='string'||!projectId||projectId.length>100))
  throw new DomainError('invalid_tool_arguments',422,'Provide a short routing query and optional project ID');
 const unbound=projectId===null;
 const projects=unbound?[]:config.projects.filter(p=>!p.archivedAt&&(projectId===undefined||p.id===projectId));
 if(projectId!=null&&!projects.length)throw new DomainError('project_not_found',404,'Project is not available for routing');
 const ordered=rankedSpecialists(config,query,projects,unbound);
 return {scope:unbound?'unbound' as const:projectId===undefined?'projects' as const:'project' as const,projectId:projectId??null,eligibleCount:ordered.length,truncated:ordered.length>12,
  candidates:ordered.slice(0,12).map(({id,name,routingRemit,projects,skills,named,score,matchedOn})=>({
   id,name,routingRemit,projectIds:projects.slice(0,20).map(p=>p.id),projects:projects.slice(0,20).map(({score,nameMatch,skillMatch,...project})=>project),
   skills:skills.slice(0,3).map(skill=>skill.name),
   ...(matchedOn.length?{matchedOn}:{}),
   evidence:named||score>0?'keyword_overlap' as const:'no_keyword_overlap' as const,readiness:'unverified' as const})),
  note:'Compare public remit, name, member Projects and Skill names by meaning. Search for the owner of the requested evidence. No keyword overlap is not proof of no fit. Lookup is not authorization or a launch guarantee.'};
}
