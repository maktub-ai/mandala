import {summarizeOperations,type NativeItem} from './execution';
import type {DisplayEvent} from './types';

/** What the host itself recorded while a delegated run or an Agent reply was produced. */
export type ReceiptCommand={command:string;exitCode?:number|null;status:string;tests?:string;tail?:string};
export type ReceiptChange={path:string;kind:string;added?:number;removed?:number};
export type ReceiptFlag='skipped_tests_added'|'test_files_deleted'|'failure_not_rerun'|'approval_denied'|'interrupted'|'no_records';
export type ReceiptRecords={commands:ReceiptCommand[];changes:ReceiptChange[];flags:ReceiptFlag[];omitted?:{commands?:number;changes?:number}};

const testCommand=/\b(test|tests|vitest|jest|pytest|mocha|playwright|cargo test|go test|rspec|phpunit|tsc|typecheck|lint|eslint|check)\b/i;
const testFile=/(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i;
const skipMarker=/\b(?:it|test|describe)\.skip\s*\(|\bx(?:it|describe|test)\s*\(|@Disabled\b|@pytest\.mark\.skip|\bt\.Skip\(|@unittest\.skip|\.todo\s*\(/;
// Values that look like credentials never leave the run, even inside a trimmed output line.
const secret=/((?:api[_-]?key|token|secret|password|passwd|authorization|bearer|cookie)["'\s:=]+)[^\s"']+/gi;
export const redactLine=(line:string)=>line.replace(secret,'$1[redacted]').replace(/\b(sk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{8,}/g,'[redacted]');
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
const args=(item:NativeItem)=>item.arguments&&typeof item.arguments==='object'?item.arguments as Record<string,unknown>:{};
const str=(value:unknown)=>typeof value==='string'&&value.trim()?value:undefined;

function kindOf(item:NativeItem):'command'|'change'|undefined{
 if(item.type==='commandExecution')return 'command';
 if(item.type==='fileChange')return 'change';
 if(item.server==='ACP')return item.kind==='execute'?'command':['edit','delete','move'].includes(item.kind??'')?'change':undefined;
 if(item.server==='OMP')return item.tool==='bash'?'command':item.tool==='edit'||item.tool==='write'?'change':undefined;
 if(item.server==='Pi')return /^bash$/i.test(item.tool??'')?'command':/^(edit|write)$/i.test(item.tool??'')?'change':undefined;
 return undefined;
}

/** Keep the lines a reader needs: test counts and the end of a failure, never the whole log. */
function outputFacts(output:string,failed:boolean){
 const lines=output.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
 const counts=lines.filter(line=>/\b\d+\s+(passed|failed|skipped|pending|todo|errors?)\b|\bTests?:\s|\bTest Files\b/i.test(line)).slice(-3);
 const tail=failed?lines.filter(line=>!counts.includes(line)).slice(-3):[];
 return {...(counts.length?{tests:clip(redactLine(counts.join(' · ')),240)}:{}),...(tail.length?{tail:clip(redactLine(tail.join(' ⏎ ')),300)}:{})};
}

function diffCounts(diff:string){
 let added=0,removed=0;
 for(const line of diff.split('\n')){
  if(line.startsWith('+++')||line.startsWith('---'))continue;
  if(line.startsWith('+'))added++;else if(line.startsWith('-'))removed++;
 }
 return {added,removed};
}

/** Deterministic records and flags for one run, built from its stored events. */
export function receiptRecords(events:DisplayEvent[],{maxCommands=12,maxChanges=20}:{maxCommands?:number;maxChanges?:number}={}):ReceiptRecords{
 const commands:ReceiptCommand[]=[],changes=new Map<string,ReceiptChange>(),flags=new Set<ReceiptFlag>();
 for(const op of summarizeOperations(events)){
  const item=op.item,kind=kindOf(item);
  if(op.status==='interrupted')flags.add('interrupted');
  if(op.status==='declined'||item.status==='declined')flags.add('approval_denied');
  if(kind==='command'){
   const command=str(item.command)??str(args(item).command)??item.tool??'command';
   const exitCode=typeof item.exitCode==='number'?item.exitCode:undefined;
   const failed=exitCode!==undefined?exitCode!==0:op.status==='failed';
   const output=op.output||str(item.aggregatedOutput)||(typeof item.result==='string'?item.result:'');
   commands.push({command:clip(redactLine(command),200),...(exitCode!==undefined?{exitCode}:{}),status:failed?'failed':op.status,...outputFacts(output,failed)});
  }
  if(kind==='change'){
   const entries=item.changes?.length?item.changes.map(change=>({path:change.path,kind:change.kind?.type??'update',diff:change.diff??''})):
    [{path:str(item.locations?.[0]?.path)??str(args(item).file_path)??str(args(item).path)??'',kind:item.kind==='delete'?'delete':'update',diff:[str(args(item).new_string),str(args(item).content)].filter(Boolean).map(text=>text!.split('\n').map(line=>'+'+line).join('\n')).join('\n')}];
   for(const entry of entries){
    if(!entry.path)continue;
    const counts=entry.diff?diffCounts(entry.diff):undefined,previous=changes.get(entry.path);
    changes.set(entry.path,{path:entry.path,kind:previous&&previous.kind!==entry.kind&&entry.kind!=='delete'?previous.kind:entry.kind,
     ...(counts||previous?{added:(previous?.added??0)+(counts?.added??0),removed:(previous?.removed??0)+(counts?.removed??0)}:{})});
    if(entry.kind==='delete'&&testFile.test(entry.path))flags.add('test_files_deleted');
    if(entry.diff.split('\n').some(line=>line.startsWith('+')&&!line.startsWith('+++')&&skipMarker.test(line)))flags.add('skipped_tests_added');
   }
  }
 }
 // A failure counts as handled only when the same command later succeeded.
 commands.forEach((command,index)=>{
  if(command.status==='failed'&&!commands.slice(index+1).some(later=>later.command===command.command&&later.status!=='failed'))flags.add('failure_not_rerun');
 });
 if(!commands.length&&!changes.size)flags.add('no_records');
 // Prefer failures and test runs when trimming, then the most recent commands.
 const ranked=commands.map((command,index)=>({command,index,weight:command.status==='failed'?0:testCommand.test(command.command)?1:2}));
 const kept=ranked.sort((a,b)=>a.weight-b.weight||b.index-a.index).slice(0,maxCommands).sort((a,b)=>a.index-b.index).map(entry=>entry.command);
 const allChanges=[...changes.values()];
 const omitted={...(commands.length>kept.length?{commands:commands.length-kept.length}:{}),...(allChanges.length>maxChanges?{changes:allChanges.length-maxChanges}:{})};
 return {commands:kept,changes:allChanges.slice(0,maxChanges),flags:[...flags],...(Object.keys(omitted).length?{omitted}:{})};
}

/** Fit a packet into a byte budget, shedding the least useful parts first. */
export function fitPacket<T extends Record<string,unknown>>(packet:T,budget=6000):T{
 const size=(value:unknown)=>new TextEncoder().encode(JSON.stringify(value)).length;
 let current:Record<string,unknown>={...packet};
 if(size(current)<=budget)return current as T;
 const shorten=(key:string,max:number)=>{if(typeof current[key]==='string')current[key]=clip(current[key] as string,max);};
 for(const [key,max] of [['previous',300],['brief',600],['agentClaim',1800],['userRequest',800]] as const){shorten(key,max);if(size(current)<=budget)return current as T;}
 const records=current.records as ReceiptRecords|undefined;
 if(records){
  const next={...records,changes:[...records.changes],commands:[...records.commands]};
  current={...current,records:next};
  while(size(current)>budget&&next.changes.length>3){next.changes.pop();next.omitted={...next.omitted,changes:(next.omitted?.changes??0)+1};}
  while(size(current)>budget&&next.commands.length>3){next.commands.shift();next.omitted={...next.omitted,commands:(next.omitted?.commands??0)+1};}
 }
 shorten('agentClaim',800);
 return current as T;
}
