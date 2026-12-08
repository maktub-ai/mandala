import {useState, type ReactNode} from 'react';
import type {ChatMessage} from '../shared/chat-turns';
import type {Config,Conversation} from '../shared/types';
import type {CollaborationHandoff,CollaborationHandoffHistory} from '../shared/collaboration-handoff';
import {CollaborationReceipt,CollaborationReceiptRow,handoffStatus,previousAssignmentState} from './CollaborationHandoffReceipt';
import type {StatusShape} from './ui/StatusMark';
import {api} from './api';
import Button from './ui/Button';
import OperationCard,{OperationLink,OperationProgress} from './OperationCard';
import IdentityAvatar from './IdentityAvatar';
import StatusLabel from './ui/StatusLabel';
import Disclosure from './ui/Disclosure';
import MarkdownMessage from './MarkdownMessage';
import {useLanguage} from './i18n';
import Icon from './ui/Icon';
import {collabFocusEvent} from './mandala-collab';
import {useContentPreview} from './ContentPreviewContext';

type BubbleActions = { renderCopy?: (key: string, text: string) => ReactNode };
type Message = NonNullable<ChatMessage['agentMessage']>;
type Tone = 'neutral'|'active'|'success'|'warning'|'danger';
type MainReceiptContext = {mainChats?:ReadonlyMap<string,Conversation>;handoffs?:CollaborationHandoffHistory};
type RowState = {label:string;tone:Tone;icon:'check'|'error'|'clock';shape?:StatusShape};
/** Turn key of Mandala's summary that continued a reply, when one exists. */
export type SummaryLookup = (messageId:string)=>number|undefined;

function receivingChatId(message:Message,{mainChats,handoffs}:MainReceiptContext) {
 const id=message.targetConversationId;
 const scoped=message.followUp||handoffs?.byOriginalMessage.has(message.id)||handoffs?.replacementMessages.has(message.id);
 return id && (!scoped || !mainChats || mainChats.has(id)) ? id : undefined;
}

export const summaryTurnSelector=(key:number)=>`.chat-turn[data-turn-key="${key}"]`;
function scrollToSummary(key:number){
 const node=document.querySelector<HTMLElement>(summaryTurnSelector(key));
 if(!node)return;
 node.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
 node.focus({preventScroll:true});
}

/** Whether the two-line preview may hide part of a reply. */
const isLong=(text:string)=>text.length>110||/\n\s*\S/.test(text.trim())||/[#`|>]/.test(text);

/** A one-line plain-text glimpse of Markdown, for summaries that must stay on one line. */
export function plainGlimpse(text:string){
 return text.replace(/```[\s\S]*?```/g,' ').replace(/[#>*_`~|-]+/g,' ').replace(/\[([^\]]*)\]\([^)]*\)/g,'$1').replace(/\s+/g,' ').trim();
}

/** Handed-over files. Absent on events recorded before files were listed, so nothing is claimed then. */
function InquiryFiles({message}:{message:Message}){
 const {text:t}=useLanguage(),openContent=useContentPreview();
 const files=message.files;
 if(!files)return null;
 if(!files.length)return <p className="operation-row-note inquiry-files-none">{t('未附带文件','No files attached')}</p>;
 return <div className="inquiry-files" role="group" aria-label={t(`附件 ${files.length} 个`,`${files.length} attached files`)}>
  <span className="inquiry-files-label">{t(`附件 ${files.length}`,`Files ${files.length}`)}</span>
  {files.map(file=>{
   const title=file.title??file.names[0]??t('文件','File');
   const version=file.ordinal?'v'+file.ordinal:'';
   const label=t(`预览 ${title}${version?' '+version:''}`,`Preview ${title}${version?' '+version:''}`);
   const body=<><Icon name="file" size={13}/><span className="inquiry-file-name">{title}</span>{version&&<span className="inquiry-file-version">{version}</span>}</>;
   return openContent
    ?<button type="button" key={file.versionId} className="inquiry-file" aria-label={label} title={file.names.join('\n')||title} onClick={()=>openContent({kind:'asset',assetId:file.assetId,versionId:file.versionId,fileId:'0',title})}>{body}</button>
    :<a key={file.versionId} className="inquiry-file" aria-label={label} title={file.names.join('\n')||title} href={'/library/'+encodeURIComponent(file.assetId)+'?version='+encodeURIComponent(file.versionId)}>{body}</a>;
  })}
 </div>;
}

function CopyText({text}:{text:string}){
 const {text:t}=useLanguage();
 const [copied,setCopied]=useState(false);
 return <button type="button" className="operation-text-button" onClick={()=>void navigator.clipboard?.writeText(text).then(()=>{setCopied(true);setTimeout(()=>setCopied(false),1500);}).catch(()=>{})}>
  <Icon name={copied?'check':'copy'} size={13}/>{copied?t('已复制','Copied'):t('复制指令','Copy request')}
 </button>;
}

/** The exact turn the receiving Agent got, loaded only when the user asks for it. */
function DeliveredText({id}:{id:string}){
 const {text:t}=useLanguage();
 const [state,setState]=useState<{text:string;fileContext?:string}|'loading'|'error'|null>(null);
 const load=()=>{
  if(state&&state!=='error')return;
  setState('loading');
  api<{text:string;fileContext?:string}>('/agent-messages/'+encodeURIComponent(id)+'/delivery').then(setState,()=>setState('error'));
 };
 return <Disclosure className="inquiry-delivered" title={t('对方实际收到的原文','What the Agent received')} onToggle={event=>{if((event.currentTarget as HTMLDetailsElement).open)load();}}>
  {state==='loading'||state===null?<p className="operation-row-note">{t('加载中…','Loading…')}</p>
   :state==='error'?<p className="operation-row-note" data-tone="danger">{t('无法加载原文。','Could not load the delivered text.')}</p>
   :<pre className="inquiry-delivered-text">{state.text}{state.fileContext?'\n\n'+state.fileContext:''}</pre>}
 </Disclosure>;
}

/** What Mandala or another Agent asked, and which files went with it. Collapsed by default; the full request is one click away. */
function InquiryBrief({message,preview}:{message:Message;preview:'body'|'line'|'none'}){
 const {text:t}=useLanguage();
 const text=message.text?.trim()??'';
 if(!text&&!message.files)return null;
 const glimpse=plainGlimpse(text);
 return <div className="inquiry-brief">
  {preview==='body'&&glimpse&&<p className="operation-row-preview">{glimpse}</p>}
  {preview==='line'&&glimpse&&<p className="operation-row-note"><span>{t('发出的指令：','Request sent: ')}</span>{glimpse}</p>}
  <InquiryFiles message={message}/>
  {text&&<Disclosure className="inquiry-full" title={t(`查看完整指令（约 ${text.length.toLocaleString()} 字）`,`Show full request (${text.length.toLocaleString()} chars)`)}>
   <div className="inquiry-full-text"><MarkdownMessage text={text}/></div>
   <div className="inquiry-full-actions"><CopyText text={text}/></div>
   <DeliveredText id={message.id}/>
  </Disclosure>}
 </div>;
}

function RetryInquiry({id,attemptId}:{id:string;attemptId:string}){
 const {text:t}=useLanguage();
 const [pending,setPending]=useState(false),[error,setError]=useState(false);
 async function retry(){
  setPending(true);setError(false);
  try{await api('/agent-messages/'+encodeURIComponent(id)+'/retry','POST',{attemptId});}
  catch{setError(true);}
  finally{setPending(false);}
 }
 return <>
  <Button size="sm" variant="secondary" busy={pending} onClick={()=>void retry()}>{t('重试分派','Retry delegation')}</Button>
  {error&&<span role="alert" className="operation-card-error">{t('无法重试分派，请刷新后查看状态。','Could not retry delegation. Refresh to check its status.')}</span>}
 </>;
}

function useRowState(){
 const {text:t}=useLanguage();
 return (m:Message,original?:CollaborationHandoff):RowState=>{
  const previous=previousAssignmentState(original);
  if(previous&&previous!=='unconfirmed')return handoffStatus(previous,t);
  const notSubmitted=m.state==='failed'&&m.submissionState==='not_submitted';
  if(m.state==='queued')return {label:m.submissionState==='unknown'?t('提交待确认','Submission unconfirmed'):t('排队中','Queued'),tone:'warning',icon:'clock'};
  if(m.state==='running')return {label:t('执行中','Running'),tone:'active',icon:'clock'};
  if(m.state==='succeeded')return {label:t('已回复','Replied'),tone:'success',icon:'check'};
  if(m.state==='failed')return {label:notSubmitted?t('未提交','Not submitted'):t('执行未完成','Execution incomplete'),tone:'danger',icon:'error'};
  return {label:t('状态待确认','Status unconfirmed'),tone:'warning',icon:'clock'};
 };
}

/** A confirmed follow-up names the historical chat and keeps its normal keyboard and pointer navigation. */
function FollowUpReceipt({message,config,onOpen,chat,state,summaryKey,original}:{
 message:Message;config:Config;onOpen:(path:string)=>void;chat?:Conversation;state:RowState;summaryKey?:number;original?:CollaborationHandoff;
}){
 const {text:t}=useLanguage();
 const owner=config.agents.find(item=>item.id===message.targetAgentId);
 const name=chat?.title||t('原对话','Original chat');
 const previous=previousAssignmentState(original),changing=previous&&previous!=='unconfirmed';
 const delivered=!changing&&message.state==='running';
 const label=delivered?t('已送达','Delivered'):state.label;
 const canRetry=!changing&&message.state==='failed'&&message.submissionState==='not_submitted'&&message.retryAttemptId;
 const footer=canRetry?<div className="handoff-follow-action"><RetryInquiry id={message.id} attemptId={canRetry}/></div>
  :summaryKey!==undefined?<div className="handoff-follow-action"><button type="button" className="operation-text-button" onClick={()=>scrollToSummary(summaryKey)}>{t('看总结','See summary')}<Icon name="arrowDown" size={13}/></button></div>:undefined;
 return <CollaborationReceipt headless title={t('跟进已有对话','Follow-up in an existing chat')} footer={footer}>
  <CollaborationReceiptRow agent={owner} name={name} detail={owner?.name} chat={chat} onOpen={onOpen}
   linkLabel={t(`打开原对话「${name}」`,`Open original chat “${name}”`)}
   status={<StatusLabel filled icon={state.icon} tone={state.tone} shape={delivered?'check':state.shape}>{label}</StatusLabel>}/>
  <li className="handoff-follow-brief"><InquiryBrief message={message} preview="line"/></li>
 </CollaborationReceipt>;
}

/** The receiving agent's full words, folded. Mandala's summary above is what the user reads first. */
function ReplyBody({message,renderCopy}:BubbleActions&{message:Message}){
 return <>
  <MarkdownMessage text={message.reply??''}/>
  {renderCopy&&message.reply&&<div className="reply-source-actions">{renderCopy(message.id+':reply',message.reply)}</div>}
 </>;
}

export function ReplySource({message,config,onOpen,renderCopy,mainChats,handoffs}:BubbleActions&MainReceiptContext&{message:Message;config:Config;onOpen:(path:string)=>void}){
 const {text:t}=useLanguage(),owner=config.agents.find(agent=>agent.id===message.targetAgentId);
 const name=owner?.name??t('智能体','Agent'),reply=message.reply??'';
 const previous=previousAssignmentState(handoffs?.byOriginalMessage.get(message.id));
 const failed=(!previous||previous==='unconfirmed')&&(message.state==='failed'||message.state==='unknown');
 const targetId=receivingChatId(message,{mainChats,handoffs});
 const label=t(`${name} 的原始回复`,`${name}'s original reply`);
 return <Disclosure className="reply-source" data-message-id={message.id} summaryLabel={label} title={<>
   {owner?<IdentityAvatar identity={owner} kind="agent" size={20}/>:<Icon name="agent" size={16}/>}
   <span className="reply-source-title">{label}</span>
   <span className="reply-source-meta">{plainGlimpse(reply).slice(0,80)}{t(` · 约 ${reply.length.toLocaleString()} 字`,` · ${reply.length.toLocaleString()} chars`)}</span>
   {failed&&<StatusLabel filled icon="error" tone="danger">{t('执行未完成','Execution incomplete')}</StatusLabel>}
  </>}>
  <ReplyBody message={message} renderCopy={renderCopy}/>
  {targetId&&<div className="reply-source-actions"><OperationLink path={'/?conversation='+encodeURIComponent(targetId)} onOpen={onOpen} iconOnly={false} className="operation-text-button">{t('查看接收对话','View receiving chat')}</OperationLink></div>}
 </Disclosure>;
}

/** A reply Mandala has not summarized (continuation off, failed or still waiting) keeps a short preview with the full text folded. */
function AgentReply({message,config,onOpen,renderCopy,mainChats,handoffs}:BubbleActions & MainReceiptContext & {message:Message;config:Config;onOpen:(path:string)=>void}){
 const {text:t}=useLanguage(),owner=config.agents.find(agent=>agent.id===message.targetAgentId);
 const name=owner?.name??t('智能体','Agent');
 const original=previousAssignmentState(handoffs?.byOriginalMessage.get(message.id));
 const targetId=receivingChatId(message,{mainChats,handoffs});
 const notSubmitted=(!original||original==='unconfirmed')&&message.state==='failed'&&message.submissionState==='not_submitted';
 const status=original&&original!=='unconfirmed'?handoffStatus(original,t):notSubmitted?{label:t('未提交','Not submitted'),tone:'danger' as const,icon:'error' as const}
  :message.state==='failed'?{label:t('执行未完成','Execution incomplete'),tone:'danger' as const,icon:'error' as const}
  :message.state==='unknown'?{label:message.submissionState==='submitted'?t('已提交，结果待确认','Submitted, outcome unconfirmed'):t('状态待确认','Status unconfirmed'),tone:'warning' as const,icon:'clock' as const}
  :message.replyState==='parked'?{label:t('回复待处理','Reply awaiting you'),tone:'warning' as const,icon:'clock' as const}
  :message.replyState==='queued'?{label:t('等待总结','Awaiting summary'),tone:'active' as const,icon:'clock' as const}
  :{label:t('已回复','Replied'),tone:'success' as const,icon:'check' as const};
 return <OperationCard as="article" headless icon="message" title={t('智能体回复','Agent reply')} label={name+' · '+t('智能体回复','Agent reply')} tone={status.tone} attention={notSubmitted||message.replyState==='parked'}>
  <div className="operation-rows"><div className="operation-row agent-message-reply" title={message.text||undefined}>
   {owner?<IdentityAvatar identity={owner} kind="agent" size={22}/>:<Icon name="agent" size={20}/>}
   <div className="operation-row-main">
    <div className="operation-row-line"><span className="operation-row-name">{name}</span><span className="operation-row-object">{t('回复','Reply')}{message.text?' · '+plainGlimpse(message.text):''}</span></div>
    {notSubmitted?<p className="operation-row-note" data-tone="danger">{t('无法启动接收智能体。','Could not start the receiving Agent.')}</p>
     :message.reply&&<><p className="operation-row-preview">{plainGlimpse(message.reply)}</p>
      {(isLong(message.reply)||message.replyState==='parked'||renderCopy)&&<div className="operation-message-actions">{isLong(message.reply)?<Disclosure title={t('展开全文','Show full reply')}><ReplyBody message={message} renderCopy={renderCopy}/></Disclosure>:renderCopy?.(message.id+':reply',message.reply)}
       {message.replyState==='parked'&&<span className="operation-row-note">{t('未自动接续，可引用后让 Mandala 继续','Not continued automatically; quote it to continue')}</span>}</div>}</>}
   </div>
   <div className="operation-row-side">
    <StatusLabel filled icon={status.icon} tone={status.tone}>{status.label}</StatusLabel>
    {notSubmitted&&message.retryAttemptId&&<RetryInquiry key={message.retryAttemptId} id={message.id} attemptId={message.retryAttemptId}/>}
    {targetId&&<OperationLink path={'/?conversation='+encodeURIComponent(targetId)} onOpen={onOpen}>{t('查看接收对话','View receiving chat')}</OperationLink>}
   </div>
  </div></div>
 </OperationCard>;
}

const priority=(m:Message)=>m.state==='failed'||m.state==='unknown'?0:m.state==='running'?1:m.state==='queued'?2:3;

export default function AgentMessageCards({messages,config,onOpen,renderCopy,summaryOf,showReplies=true,mainChats,handoffs}:BubbleActions & MainReceiptContext & {messages:ChatMessage[];config:Config;onOpen:(path:string)=>void;summaryOf?:SummaryLookup;showReplies?:boolean}){
 const {text:t}=useLanguage(),rowState=useRowState();
 const groups=new Map<string,Message[]>();
 for(const item of messages){
  const m=item.agentMessage;
  if(item.kind!=='agent_message'||!m||m.direction==='reply'||m.direction==='sent'&&handoffs?.replacementMessages.has(m.id))continue;
  const key=m.direction==='request'?'incoming:'+m.id:mainChats&&m.followUp?'follow-up:'+m.id:m.sourceRequestEventId?'request:'+m.sourceRequestEventId:'message:'+m.id;
  groups.set(key,[...groups.get(key)??[],m]);
 }
 return <>{[...groups.entries()].map(([key,items])=>{
  const first=items[0];
  if(mainChats&&first.followUp&&first.direction==='sent'){
   const original=handoffs?.byOriginalMessage.get(first.id);
   return <FollowUpReceipt key={key} message={first} chat={mainChats.get(first.targetConversationId??'')} config={config} onOpen={onOpen}
    state={rowState(first,original)} summaryKey={summaryOf?.(first.id)} original={original}/>;
  }
  const incoming=items[0].direction==='request',replies=items.filter(m=>m.state==='succeeded').length;
  const presentation=(m:Message)=>{
   const previous=previousAssignmentState(handoffs?.byOriginalMessage.get(m.id));
   if(previous==='withdrawn'||previous==='stopping')return 'waiting';
   if(previous==='completed'||m.state==='succeeded')return 'done';
   if(m.state==='failed'||m.state==='unknown')return 'failed';
   return m.state==='running'?'active':'waiting';
  };
  const progress=items.map(presentation);
  const failed=progress.includes('failed');
  const ordered=[...items].sort((a,b)=>priority(a)-priority(b));
  const title=incoming?t('收到智能体询问','Agent inquiry received'):t('消息委派','Message delegation');
  return <OperationCard key={key} headless={items.length===1} icon="message" title={title} attention={failed} tone={failed?'danger':'neutral'}
   label={t('消息委派与回报','Message delegation and replies')}
   summary={items.length>1?<><OperationProgress states={progress} label={t(`已收到 ${replies}/${items.length} 个回复`,`${replies}/${items.length} replies`)}/><span>{t(`已收到 ${replies}/${items.length} 个回复`,`${replies}/${items.length} replies`)}</span></>:undefined}>
   <div className="operation-rows">{ordered.map(m=>{
    const related=incoming?m.sourceConversationId:receivingChatId(m,{mainChats,handoffs}),id=incoming?m.sourceAgentId:m.targetAgentId;
    const owner=config.agents.find(a=>a.id===id);
    const name=owner?.name??t(incoming?'来源智能体':'接收智能体',incoming?'Source Agent':'Receiving Agent');
    const state=rowState(m,handoffs?.byOriginalMessage.get(m.id)),notSubmitted=state.tone==='danger'&&m.state==='failed'&&m.submissionState==='not_submitted';
    const summaryKey=summaryOf?.(m.id);
    const line=notSubmitted?<p className="operation-row-note" data-tone="danger">{t('无法启动接收智能体。','Could not start the receiving Agent.')}</p>
     :summaryKey!==undefined?<div className="operation-message-actions"><span className="operation-row-note">{t('Mandala 已按你的请求总结','Mandala summarized it for your request')}</span><button type="button" className="operation-text-button" onClick={()=>scrollToSummary(summaryKey)}>{t('看总结','See summary')}<Icon name="arrowDown" size={13}/></button></div>
     :m.reply&&m.replyState==='queued'?<p className="operation-row-note">{t('回复已收到，Mandala 正在总结','Reply received; Mandala is summarizing')}</p>
     :m.reply&&m.replyState==='consumed'?<p className="operation-row-note">{t('Mandala 已接续处理','Mandala has processed the reply')}</p>
     :m.reply&&!incoming?<><p className="operation-row-preview">{plainGlimpse(m.reply)}</p>{isLong(m.reply)&&<div className="operation-message-actions"><Disclosure title={t('展开全文','Show full reply')}><MarkdownMessage text={m.reply}/></Disclosure></div>}</>
     :null;
    // Before a reply the request is the row's content; afterwards it stays available as one line.
    const brief=<InquiryBrief message={m} preview={!line?'body':'line'}/>;
    return <div className="operation-row" key={m.id}>
     {owner?<IdentityAvatar identity={owner} kind="agent" size={22}/>:<Icon name="agent" size={20}/>}
     <div className="operation-row-main">
      <div className="operation-row-line"><OperationLink path={'/agents?agent='+encodeURIComponent(id??'')} onOpen={onOpen} iconOnly={false} className="operation-row-name">{name}</OperationLink>{items.length===1&&<span className="operation-row-object">{title}</span>}</div>
      {line}
      {brief}
     </div>
     <div className="operation-row-side">
      <StatusLabel filled icon={state.icon} tone={state.tone} shape={state.shape}>{state.label}</StatusLabel>
      {notSubmitted&&m.retryAttemptId&&<RetryInquiry key={m.retryAttemptId} id={m.id} attemptId={m.retryAttemptId}/>}
      {related&&!incoming&&!mainChats&&<button type="button" className="operation-icon-link" aria-label={t('在协作中查看','Show in Collaboration')} title={t('在协作中查看','Show in Collaboration')} onClick={()=>dispatchEvent(new CustomEvent(collabFocusEvent,{detail:{conversationId:related}}))}><Icon name="panel" size={15}/></button>}
      {related&&<OperationLink path={'/?conversation='+encodeURIComponent(related)} onOpen={onOpen}>{t(incoming?'查看来源对话':'查看接收对话',incoming?'View source chat':'View receiving chat')}</OperationLink>}
     </div>
    </div>;
   })}</div>
  </OperationCard>;
 })}{showReplies&&messages.filter(item=>item.kind==='agent_message'&&item.agentMessage?.direction==='reply'&&item.agentMessage.reply?.trim()&&summaryOf?.(item.agentMessage.id)===undefined).map(item=><AgentReply renderCopy={renderCopy} key={item.key} message={item.agentMessage!} config={config} onOpen={onOpen} mainChats={mainChats} handoffs={handoffs}/>)}</>;
}
