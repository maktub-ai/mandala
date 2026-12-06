import type { ReactNode } from 'react';
import {useEffect,useState} from 'react';
import {api,requestJson} from './api';
import Button from './ui/Button';
import {useLanguage} from './i18n';
import {executionResultHref,type ChatDeliveries,type ChatTaskReview,type ConversationResult} from '../shared/conversation-results';
import Icon,{type IconName} from './ui/Icon';
import {useHint} from './hints';
import StatusLabel from './ui/StatusLabel';
import MarkdownMessage from './MarkdownMessage';
import IdentityAvatar from './IdentityAvatar';
import type {Config} from '../shared/types';
import type {Task} from '../shared/tasks';
import './execution-results.css';
import './operation-cards.css';

export function useExecutionResults(conversationId:string){
 const [value,setValue]=useState<ChatDeliveries & {id:string;error:string}>({id:'',items:[],reviews:[],error:''});
 const [revision,setRevision]=useState(0);
 useEffect(()=>{
  if(!conversationId)return;
  const controller=new AbortController();
  let active=true,inFlight=false;
  const load=async()=>{
   if(inFlight||document.hidden)return;inFlight=true;
   try{const data=await api<ChatDeliveries>('/conversations/'+conversationId+'/results?view=chat','GET',undefined,controller.signal);if(active)setValue({id:conversationId,...data,error:''});}
   catch(error){if(active)setValue({id:conversationId,items:[],reviews:[],error:(error as Error).message});}
   finally{inFlight=false;}
  };
  void load();const timer=setInterval(load,3000);document.addEventListener('visibilitychange',load);
  return()=>{active=false;controller.abort();clearInterval(timer);document.removeEventListener('visibilitychange',load);};
 },[conversationId,revision]);
 return {...(value.id===conversationId?value:{items:[],reviews:[],error:''}),retry:()=>setRevision(v=>v+1)};
}

function AcceptTask({taskId,revision,runId,onRefresh}:{taskId:string;revision:number;runId:string|null;onRefresh:()=>void}){
 const {text:t}=useLanguage(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function accept(){
  setBusy(true);setError('');
  try{
   await requestJson<Task>('/api/v2/tasks/'+encodeURIComponent(taskId)+'/accept',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':`chat-accept:${taskId}:${revision}`},body:JSON.stringify({expectedRevision:revision,expectedRunId:runId})});
  }catch(failure){
   setBusy(false);
   setError((failure as {status?:number}).status===409?t('交付已更新，请查看最新状态。','The delivery changed. Review its current state.'):(failure as Error).message);
  }finally{onRefresh();}
 }
 return <><Button type="button" size="sm" variant="primary" disabled={busy} onClick={()=>void accept()}><Icon name="check" size={14}/>{t('确认完成','Confirm completion')}</Button>{error&&<span role="alert">{error}</span>}</>;
}

/** A task awaiting review is one row: what was delivered, its state, and the two ways to act on it. */
export function ChatReviewRequests({reviews,onRefresh,onOpen}:{reviews:ChatTaskReview[];onRefresh:()=>void;onOpen:(path:string)=>void}){
 const {text:t}=useLanguage(),[hintVisible,dismissHint]=useHint('first-review');
 return <>{reviews.map((review,index)=>{
  const href='/tasks/'+encodeURIComponent(review.taskId),title=review.goal.split('\n')[0];
  return <article key={review.taskId} className="operation-card execution-review" data-attention="true" aria-label={t('待验收任务','Task awaiting review')}>
   <div className="operation-row">
    <Icon name="approval" size={18}/>
    <div className="operation-row-main"><div className="operation-row-line"><strong className="operation-row-name execution-review-title" title={title}>{title}</strong></div></div>
    <div className="operation-row-side">
     <StatusLabel filled icon="approval" tone="warning">{t('待验收','Awaiting review')}</StatusLabel>
     <a className="operation-icon-link" href={href} aria-label={t('查看任务','View task')} title={t('查看任务','View task')} onClick={event=>{if(event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;event.preventDefault();onOpen(href);}}><Icon name="external-link" size={15}/></a>
     <AcceptTask key={review.revision} {...review} onRefresh={()=>{dismissHint();onRefresh();}}/>
    </div>
   </div>
   {index===0&&hintVisible&&<p className="execution-review-hint" role="note"><span>{t('跑完不等于完成，由你来判断：满意就点「确认完成」，不满意直接在对话里回复。','A finished run is not a finished job. You decide: confirm completion if it is right, or reply in the chat if not.')}</span>
    <Button type="button" size="sm" variant="ghost" className="icon-button" aria-label={t('知道了','Got it')} title={t('知道了','Got it')} onClick={dismissHint}><Icon name="close" size={14}/></Button></p>}
  </article>;
 })}</>;
}

type BubbleActions = { onRefresh:()=>void; renderCopy?: (key: string, text: string) => ReactNode; renderLabel?: (item:ConversationResult) => ReactNode };

export default function ExecutionResults({items,config,onOpen,tasks=[],renderCopy,renderLabel,onRefresh}:BubbleActions & {items:ConversationResult[];config:Config;onOpen:(path:string)=>void;tasks?:readonly Task[]}){
 return <>{items.map(item=><ExecutionResult onRefresh={onRefresh} renderCopy={renderCopy} renderLabel={renderLabel} key={item.id} item={item} config={config} onOpen={onOpen} tasks={tasks}/>)}</>;
}

function ExecutionResult({item,config,onOpen,tasks,renderCopy,renderLabel,onRefresh}:BubbleActions & {item:ConversationResult;config:Config;onOpen:(path:string)=>void;tasks:readonly Task[]}){
 const {text: localize, language}=useLanguage(),en=language !== 'zh-CN';
 const sender=config.agents.find(agent=>agent.id===item.agentId);
 const labels:Record<ConversationResult['state'],string>=en
  ?{queued:'Queued',starting:'Starting',running:'Running',approval:'Approval needed',succeeded:'Run finished',failed:'Run failed',interrupted:'Interrupted',unknown:'Status unconfirmed',legacy_unverified:'Status unconfirmed'}
  :{queued:'排队中',starting:'启动中',running:'执行中',approval:'待批准',succeeded:'执行结束',failed:'执行失败',interrupted:'已中断',unknown:'状态待确认',legacy_unverified:'状态待确认'};
 const icon:IconName=item.state==='failed'?'error':item.state==='succeeded'?'check':item.state==='interrupted'?'stop':'clock';
 const date=new Date(item.createdAt),today=new Date(),sameDay=date.toDateString()===today.toDateString();
 const time=date.toLocaleTimeString(language,{hour:'2-digit',minute:'2-digit',hour12:false});
 const stamp=(sameDay?(localize('今天', 'Today')):date.toLocaleDateString(language,{...(date.getFullYear()!==today.getFullYear()?{year:'numeric' as const}:{}),month:'short',day:'numeric'}))+' '+time;
 const summary=item.summary.trim(),root=tasks.find(task=>task.id===item.taskId),rootPath='/tasks/'+encodeURIComponent(root?.id??item.taskId),rootTitle=root?.goal.split('\n')[0];
 const link=(href:string,label:string,icon:IconName)=><a href={href} onClick={event=>{if(event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;event.preventDefault();onOpen(href);}}><Icon name={icon} size={14}/>{label}</a>;
 return <article className="execution-result agent-reply" aria-label={item.title+(localize(' · 执行结果', ' · Execution result'))}>
  {renderLabel?.(item)}
  <div className="chat-reply-bubble">{!renderLabel&&<a className="execution-result-task" href={rootPath} title={rootTitle} aria-label={localize('所属任务：','Task: ')+(rootTitle??item.title)} onClick={event=>{if(event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;event.preventDefault();onOpen(rootPath);}}><Icon name="undo-2" size={13}/>{localize('任务','Task')}{rootTitle&&<> · <span>{rootTitle}</span></>}</a>}<header className="agent-reply-header"><div className="message-avatar">{sender?<IdentityAvatar identity={sender} kind="agent" size={24}/>:<Icon name="agent" size={18}/>}</div><span className="message-name execution-result-sender">{sender?.name??localize('智能体','Agent')}</span><span className="chat-reply-source">{localize('任务回报','Task reply')}</span></header>
  <div className="execution-result-heading"><Icon name="message" size={14}/><strong title={item.title}>{item.title}</strong></div>
  {item.reportAccessBlocked&&<p className="field-hint">{localize('Mandala 缺少读取交付物或来源资料的权限。授权后会使用本次执行结果补报。','Mandala needs access to the deliverables or source material. Once access is granted, it will report on this execution.')}</p>}
  {summary&&<div className="execution-result-body"><MarkdownMessage text={summary}/></div>}
  {renderCopy && <span className="message-actions bubble-copy">{renderCopy(item.id, summary || item.title)}</span>}
  </div>
  <div className="execution-result-footer">
   <div className="execution-result-meta"><StatusLabel icon={icon} tone={item.state==='failed'?'danger':'neutral'}>{labels[item.state]}</StatusLabel>{item.awaitingReview&&<StatusLabel icon="approval" tone="warning">{localize('待验收', 'Awaiting review')}</StatusLabel>}{item.taskState==='completed'&&item.completion&&<StatusLabel icon="check" tone="success">{item.completion.sourceRunId!==item.runId?localize('任务已完成','Task completed'):item.completion.completedBy==='user'?localize('用户已验收','Accepted by user'):item.completion.completedBy==='checks'?localize('检查通过，任务完成','Checks passed; task completed'):item.completion.completedBy==='agent'?localize('智能体确认完成','Marked completed by Agent'):localize('已交付，任务完成','Delivered; task completed')}</StatusLabel>}{item.taskState==='cancelled'&&<StatusLabel icon="stop">{localize('任务已取消','Task cancelled')}</StatusLabel>}<time dateTime={item.createdAt} title={date.toLocaleString(language)}>{stamp}</time></div>
   <div className="execution-result-actions">{renderLabel&&link(rootPath,rootTitle?localize('任务 · ','Task · ')+(rootTitle.length>24?rootTitle.slice(0,23)+'…':rootTitle):localize('查看任务','View task'),'target')}{item.awaitingReview&&<AcceptTask key={item.taskRevision} taskId={item.taskId} revision={item.taskRevision} runId={item.runId} onRefresh={onRefresh}/>} {item.conversationId&&link(executionResultHref(item.conversationId,item.runId),localize('查看执行详情', 'View execution details'),'arrowRight')}{item.artifactCount>0&&link('/tasks/'+encodeURIComponent(item.taskId),localize(`查看产物（${item.artifactCount}）`, `Deliverables (${item.artifactCount})`),'files')}</div>
  </div>
 </article>;
}
