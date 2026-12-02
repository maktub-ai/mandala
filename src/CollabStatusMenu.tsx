import {useRef,useState,type ReactNode} from 'react';
import type {Task,TaskState,RunControl} from '../shared/tasks';
import {DropdownMenu,DropdownMenuTrigger,DropdownMenuContent,DropdownMenuItem,DropdownMenuSeparator,DropdownMenuLabel} from './components/ui/dropdown-menu';
import Icon from './ui/Icon';
import StatusMark,{statusShape} from './ui/StatusMark';
import {taskTone} from './TaskWorkCard';
import {taskRequest} from './TaskWorkspace';
import {api} from './api';
import {useLanguage} from './i18n';
import {waitLabel} from '../shared/conversation-state';
import type {ConversationProgress} from '../shared/conversation-progress';

/**
 * The status label is the control: it reads as plain status text, shows a chevron on hover and opens
 * a short menu of the states the user may set. Right-clicking the row opens the same menu (see `open`).
 * There is no separate button on the row, so the panel stays a list of work rather than of actions.
 */
type Choice={key:string;label:string;icon:ReactNode;current?:boolean;danger?:boolean;run:()=>Promise<void>|void};

const taskWords:Record<TaskState,[string,string]>={todo:['待开始','To do'],running:['进行中','In progress'],waiting:['等待中','Waiting'],review:['待验收','Awaiting review'],completed:['已完成','Completed'],cancelled:['已取消','Cancelled']};
const activeRun=(runs:RunControl[])=>runs.some(run=>['queued','starting','running','approval','unknown'].includes(run.state));

type Group={title?:string;items:Choice[]};

/** The menu first says where the item is now (and why it waits), then what you can do, then how to file it. */
function Menu({label,trigger,triggerClass,tone,open,onOpen,current,hint,groups,error}:{
 label:string;trigger:ReactNode;triggerClass:string;tone:string;open:boolean;onOpen:(open:boolean)=>void;
 current:{mark:ReactNode;label:string;detail?:string};hint?:string;groups:Group[];error:string;
}){
 const {text:t}=useLanguage();
 return <DropdownMenu open={open} onOpenChange={onOpen}>
  <DropdownMenuTrigger asChild><button type="button" className={triggerClass+' collab-status-trigger'} data-tone={tone} aria-label={label}>{trigger}<Icon name="chevronDown" size={12}/></button></DropdownMenuTrigger>
  <DropdownMenuContent align="start" className="collab-status-menu">
   <DropdownMenuLabel className="collab-status-menu-label">{t('当前状态','Current status')}</DropdownMenuLabel>
   <div className="collab-status-menu-current" data-tone={tone}>{current.mark}<span className="collab-status-menu-text">{current.label}</span></div>
   {current.detail&&<p className="collab-status-menu-hint">{current.detail}</p>}
   {hint&&<p className="collab-status-menu-hint">{hint}</p>}
   {groups.filter(group=>group.items.length).map((group,index)=><div key={index}>
    <DropdownMenuSeparator/>
    {group.title&&<DropdownMenuLabel className="collab-status-menu-label">{group.title}</DropdownMenuLabel>}
    {group.items.map(choice=><DropdownMenuItem key={choice.key} variant={choice.danger?'destructive':'default'} disabled={!!hint&&choice.key!=='open'} onSelect={()=>void choice.run()}>
     {choice.icon}<span className="collab-status-menu-text">{choice.label}</span>{choice.current&&<Icon name="check" size={14}/>}
    </DropdownMenuItem>)}
   </div>)}
   {error&&<p className="collab-status-menu-error" role="alert">{error}</p>}
  </DropdownMenuContent>
 </DropdownMenu>;
}

export function useStatusMenuState(){
 const [open,setOpen]=useState(false);
 return {open,setOpen,openFromRow:(event:{preventDefault:()=>void})=>{event.preventDefault();setOpen(true);}};
}

export function TaskStatusMenu({task,open,onOpen,onChanged,onOpenTask}:{task:Task;open:boolean;onOpen:(open:boolean)=>void;onChanged:()=>void;onOpenTask:()=>void}){
 const {text:t}=useLanguage(),[busy,setBusy]=useState(false),[error,setError]=useState(''),[running,setRunning]=useState(false),checked=useRef('');
 const tone=taskTone(task.state),title=task.goal.split('\n')[0];
 // Moves refuse while a run is live; read that before offering moves instead of failing after a click.
 const show=async(next:boolean)=>{
  onOpen(next);setError('');
  if(!next||checked.current===task.id+':'+task.revision)return;
  try{const control=await taskRequest<{revision:number;runs:RunControl[]}>('/'+task.id+'/control');setRunning(activeRun(control.runs));checked.current=task.id+':'+task.revision;}catch{setRunning(false);}
 };
 const move=async(state:TaskState)=>{
  if(busy||state===task.state)return;setBusy(true);setError('');
  try{await taskRequest('/'+task.id+'/move','POST',{expectedRevision:task.revision,state},crypto.randomUUID());onOpen(false);onChanged();}
  catch(failure){onOpen(true);setError((failure as Error).message);}
  finally{setBusy(false);}
 };
 const mark=(state:TaskState)=><span className="collab-status-mark" data-tone={taskTone(state)}><StatusMark tone={taskTone(state)} shape={statusShape(state)}/></span>;
 const item=(state:TaskState,label=t(...taskWords[state])):Choice=>({key:state,label,icon:mark(state),current:task.state===state,run:()=>move(state)});
 const closed=task.state==='completed'||task.state==='cancelled';
 const openTask:Choice={key:'open',label:t('打开任务','Open task'),icon:<Icon name="arrowRight" size={14}/>,run:()=>{onOpen(false);onOpenTask();}};
 const groups:Group[]=closed
  ?[{title:t('操作','Actions'),items:[{key:'todo',label:t('重新打开','Reopen'),icon:<Icon name="rotate" size={14}/>,run:()=>move('todo')},openTask]}]
  :[
   {title:t('操作','Actions'),items:task.state==='review'?[item('completed',t('确认完成','Confirm completion')),{key:'open',label:t('要求修改…','Request changes…'),icon:<Icon name="edit" size={14}/>,run:()=>{onOpen(false);onOpenTask();}}]:[openTask]},
   {title:t('改为','Change to'),items:[item('completed',t('已完成','Completed')),item('review'),item('todo')].filter(choice=>!choice.current)},
   {items:[{key:'cancelled',label:t('取消任务','Cancel task'),icon:<Icon name="close" size={14}/>,danger:true,run:()=>move('cancelled')}]},
  ];
 return <Menu label={t('修改任务状态：','Change task status: ')+title} triggerClass="mandala-collab-task-state" tone={tone} open={open} onOpen={next=>void show(next)}
  trigger={<>{mark(task.state)}{t(...taskWords[task.state])}</>}
  current={{mark:mark(task.state),label:t(...taskWords[task.state])}}
  hint={running?t('正在执行，停止后才能改状态。','A run is active; stop it to change the status.'):undefined}
  groups={running?[{items:[openTask]}]:groups} error={error}/>;
}

type ChatFacts=Pick<ConversationProgress,'executionStatus'|'lastOutcome'|'queueWait'|'held'>;

/**
 * A Chat's menu shows its real state and waiting reason, then the actions that change execution
 * (stop this turn, stop and pause receiving, confirm an unconfirmed turn ended, pause or resume
 * receiving), then filing it as completed. Stopping only ends the current turn; queued work goes on
 * unless receiving is paused.
 */
export function ChatStatusMenu({id,title,completed,trigger,tone,statusLabel,facts={},open,onOpen,onChanged}:{id:string;title:string;completed:boolean;trigger:ReactNode;tone:string;statusLabel:string;facts?:ChatFacts;open:boolean;onOpen:(open:boolean)=>void;onChanged:()=>void}){
 const {text:t}=useLanguage(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const act=async(request:()=>Promise<unknown>)=>{
  if(busy)return;setBusy(true);setError('');
  try{await request();onOpen(false);onChanged();}
  catch(failure){onOpen(true);setError((failure as Error).message);}
  finally{setBusy(false);}
 };
 const chat='/conversations/'+encodeURIComponent(id);
 const file=(complete:boolean)=>complete===completed?undefined:act(()=>api('/conversation-progress/'+encodeURIComponent(id),'POST',{action:complete?'complete':'reopen'}));
 const status=facts.executionStatus??'idle',active=status==='running'||status==='approval';
 const execution:Choice[]=[
  ...(active?[
   {key:'stop',label:t('停止本轮','Stop this turn'),icon:<Icon name="stop" size={14}/>,run:()=>act(()=>api(chat+'/stop','POST',{}))},
   {key:'stop-hold',label:t('停止并暂停接收','Stop and pause receiving'),icon:<Icon name="stop" size={14}/>,run:()=>act(()=>api(chat+'/stop','POST',{hold:true}))},
  ]:[]),
  ...(status==='unconfirmed'?[{key:'confirm',label:t('确认已停止','Confirm it stopped'),icon:<Icon name="check" size={14}/>,run:()=>act(()=>api(chat+'/confirm-stopped','POST',{}))}]:[]),
  facts.held
   ?{key:'resume',label:t('恢复接收','Resume receiving'),icon:<Icon name="play" size={14}/>,run:()=>act(()=>api(chat+'/receiving','POST',{receiving:true}))}
   :{key:'hold',label:t('暂停接收','Pause receiving'),icon:<Icon name="clock" size={14}/>,run:()=>act(()=>api(chat+'/receiving','POST',{receiving:false}))},
 ];
 const detail=[facts.queueWait?waitLabel(facts.queueWait,t):'',facts.held&&facts.queueWait?.reason!=='held'?t('已暂停接收','Receiving is paused'):''].filter(Boolean).join(' · ');
 return <Menu label={t('修改对话状态：','Change chat status: ')+title} triggerClass="mandala-chat-status-trigger" tone={tone} open={open} onOpen={next=>{onOpen(next);setError('');}} trigger={trigger} error={error}
  current={{mark:trigger,label:statusLabel,...(detail?{detail}:{})}}
  groups={[
   {title:t('执行','Execution'),items:execution},
   {title:t('归档','File'),items:[
    completed
     ?{key:'reopen',label:t('重新打开','Reopen'),icon:<Icon name="rotate" size={14}/>,run:()=>file(false)}
     :{key:'done',label:t('标记为已完成','Mark completed'),icon:<span className="collab-status-mark" data-tone="success"><StatusMark tone="success" shape="check"/></span>,run:()=>file(true)},
   ]},
  ]}/>;
}
