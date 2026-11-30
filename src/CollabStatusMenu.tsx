import {useRef,useState,type ReactNode} from 'react';
import type {Task,TaskState,RunControl} from '../shared/tasks';
import {DropdownMenu,DropdownMenuTrigger,DropdownMenuContent,DropdownMenuItem,DropdownMenuSeparator,DropdownMenuLabel} from './components/ui/dropdown-menu';
import Icon from './ui/Icon';
import StatusMark,{statusShape} from './ui/StatusMark';
import {taskTone} from './TaskWorkCard';
import {taskRequest} from './TaskWorkspace';
import {api} from './api';
import {useLanguage} from './i18n';

/**
 * The status label is the control: it reads as plain status text, shows a chevron on hover and opens
 * a short menu of the states the user may set. Right-clicking the row opens the same menu (see `open`).
 * There is no separate button on the row, so the panel stays a list of work rather than of actions.
 */
type Choice={key:string;label:string;icon:ReactNode;current?:boolean;danger?:boolean;run:()=>Promise<void>|void};

const taskWords:Record<TaskState,[string,string]>={todo:['待开始','To do'],running:['进行中','In progress'],waiting:['等待中','Waiting'],review:['待验收','Awaiting review'],completed:['已完成','Completed'],cancelled:['已取消','Cancelled']};
const activeRun=(runs:RunControl[])=>runs.some(run=>['queued','starting','running','approval','unknown'].includes(run.state));

function Menu({label,trigger,triggerClass,tone,open,onOpen,hint,choices,error}:{
 label:string;trigger:ReactNode;triggerClass:string;tone:string;open:boolean;onOpen:(open:boolean)=>void;hint?:string;choices:Choice[][];error:string;
}){
 const {text:t}=useLanguage();
 return <DropdownMenu open={open} onOpenChange={onOpen}>
  <DropdownMenuTrigger asChild><button type="button" className={triggerClass+' collab-status-trigger'} data-tone={tone} aria-label={label}>{trigger}<Icon name="chevronDown" size={12}/></button></DropdownMenuTrigger>
  <DropdownMenuContent align="start" className="collab-status-menu">
   <DropdownMenuLabel className="collab-status-menu-label">{t('改为','Change to')}</DropdownMenuLabel>
   {hint&&<p className="collab-status-menu-hint">{hint}</p>}
   {choices.filter(group=>group.length).map((group,index)=><div key={index}>
    {index>0&&<DropdownMenuSeparator/>}
    {group.map(choice=><DropdownMenuItem key={choice.key} variant={choice.danger?'destructive':'default'} disabled={!!hint&&choice.key!=='open'} onSelect={()=>void choice.run()}>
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
 const choices:Choice[][]=closed
  ?[[item('completed'),{key:'todo',label:t('重新打开','Reopen'),icon:<Icon name="rotate" size={14}/>,run:()=>move('todo')}]]
  :[
   task.state==='review'?[item('completed',t('确认完成','Confirm completion')),{key:'open',label:t('要求修改…','Request changes…'),icon:<Icon name="edit" size={14}/>,run:()=>{onOpen(false);onOpenTask();}}]:[item('completed',t('标记为已完成','Mark completed'))],
   [item('review'),item('todo')].filter(choice=>!choice.current||task.state!=='review'),
   [{key:'cancelled',label:t('取消任务','Cancel task'),icon:<Icon name="close" size={14}/>,danger:true,run:()=>move('cancelled')}],
  ];
 return <Menu label={t('修改任务状态：','Change task status: ')+title} triggerClass="mandala-collab-task-state" tone={tone} open={open} onOpen={next=>void show(next)}
  trigger={<>{mark(task.state)}{t(...taskWords[task.state])}</>}
  hint={running?t('正在执行，停止后才能改状态。','A run is active; stop it to change the status.'):undefined}
  choices={running?[[{key:'open',label:t('打开任务','Open task'),icon:<Icon name="arrowRight" size={14}/>,run:()=>{onOpen(false);onOpenTask();}}]]:choices} error={error}/>;
}

export function ChatStatusMenu({id,title,completed,trigger,tone,open,onOpen,onChanged}:{id:string;title:string;completed:boolean;trigger:ReactNode;tone:string;open:boolean;onOpen:(open:boolean)=>void;onChanged:()=>void}){
 const {text:t}=useLanguage(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const set=async(complete:boolean)=>{
  if(busy||complete===completed)return;setBusy(true);setError('');
  try{await api('/conversation-progress/'+encodeURIComponent(id),'POST',{action:complete?'complete':'reopen'});onOpen(false);onChanged();}
  catch(failure){onOpen(true);setError((failure as Error).message);}
  finally{setBusy(false);}
 };
 return <Menu label={t('修改对话状态：','Change chat status: ')+title} triggerClass="mandala-chat-status-trigger" tone={tone} open={open} onOpen={next=>{onOpen(next);setError('');}} trigger={trigger} error={error}
  choices={[[
   {key:'done',label:t('标记为已完成','Mark completed'),icon:<span className="collab-status-mark" data-tone="success"><StatusMark tone="success" shape="check"/></span>,current:completed,run:()=>set(true)},
   {key:'reopen',label:completed?t('重新打开','Reopen'):t('进行中','In progress'),icon:completed?<Icon name="rotate" size={14}/>:<span className="collab-status-mark" data-tone="active"><StatusMark tone="active" shape="play"/></span>,current:!completed,run:()=>set(false)},
  ]]}/>;
}
