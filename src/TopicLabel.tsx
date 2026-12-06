import type {MouseEvent} from 'react';
import type {Config,Conversation} from '../shared/types';
import {occupancyLabel} from '../shared/conversation-state';
import type {AnchorSource,TurnAnchor} from './turn-anchors';
import {HoverCard,HoverCardContent,HoverCardTrigger} from './components/ui/hover-card';
import IdentityAvatar from './IdentityAvatar';
import Icon from './ui/Icon';
import {useLanguage} from './i18n';
import {collabFocusEvent} from './mandala-collab';
import './topic-labels.css';

/** What the label needs from the surrounding chat. Kept as one object so every label behaves the same. */
export type TopicContext={
 chats:ReadonlyMap<string,Conversation>;config:Config;lens:string|null;
 onLens:(conversationId:string)=>void;onOpen:(path:string)=>void;onHover?:(conversationId:string|null)=>void;
};

export const chatPath=(id:string)=>'/?conversation='+encodeURIComponent(id);
const relation:Record<AnchorSource,[string,string]>={
 followUp:['跟进了这段对话','Followed up this chat'],delegate:['交给这段对话执行','Handed to this chat'],receipt:['这段对话的回报','Report from this chat'],
 request:['来自这段对话的询问','Inquiry from this chat'],reference:['你引用了这段对话','You referenced this chat'],read:['Mandala 读取了这段对话','Mandala read this chat'],
};

function useChatFacts({chats,config}:Pick<TopicContext,'chats'|'config'>){
 const {text:t}=useLanguage();
 return (id:string)=>{
  const chat=chats.get(id),agent=config.agents.find(item=>item.id===chat?.agentId);
  return {chat,agent,title:chat?.title?.trim()||t('未命名对话','Untitled chat')};
 };
}

/** Plain click scopes the stream to the chat; Cmd/Ctrl-click opens it, like a link. */
function activate(event:MouseEvent,id:string,{onLens,onOpen}:TopicContext){
 if(event.metaKey||event.ctrlKey){event.preventDefault();onOpen(chatPath(id));return;}
 onLens(id);
}

function Details({anchor,context}:{anchor:TurnAnchor;context:TopicContext}){
 const {text:t}=useLanguage(),facts=useChatFacts(context)(anchor.conversationId);
 const lensed=context.lens===anchor.conversationId;
 return <div className="topic-card">
  <div className="topic-card-head">
   {facts.agent?<IdentityAvatar identity={facts.agent} kind="agent" size={24}/>:<Icon name="message" size={18}/>}
   <div><strong>{facts.title}</strong><small>{[facts.agent?.name,facts.chat?occupancyLabel(facts.chat.status,facts.chat.lastOutcome,t):undefined].filter(Boolean).join(' · ')}</small></div>
  </div>
  <p className="topic-card-relation">{t(...relation[anchor.source])}</p>
  <div className="topic-card-actions">
   <button type="button" onClick={()=>context.onLens(anchor.conversationId)}><Icon name="filter" size={14}/>{lensed?t('退出只看','Show everything'):t('只看相关消息','Only related messages')}</button>
   <button type="button" onClick={()=>context.onOpen(chatPath(anchor.conversationId))}><Icon name="arrowRight" size={14}/>{t('打开对话','Open chat')}</button>
   <button type="button" onClick={()=>dispatchEvent(new CustomEvent(collabFocusEvent,{detail:{conversationId:anchor.conversationId}}))}><Icon name="panel" size={14}/>{t('在协作面板中定位','Show in Collaboration')}</button>
  </div>
 </div>;
}

function Chip({anchor,context,compact}:{anchor:TurnAnchor;context:TopicContext;compact?:boolean}){
 const {text:t}=useLanguage(),facts=useChatFacts(context)(anchor.conversationId);
 const name=[facts.agent?.name,facts.title].filter(Boolean).join(' · ');
 const lensed=context.lens===anchor.conversationId;
 return <HoverCard onOpenChange={open=>context.onHover?.(open?anchor.conversationId:null)}>
  <HoverCardTrigger asChild>
   <button type="button" className="topic-chip" data-compact={compact||undefined} aria-pressed={lensed}
    aria-label={t(`关于「${name}」，点按只看相关消息`,`About “${name}”. Click to show only related messages`)}
    onClick={event=>activate(event,anchor.conversationId,context)}>
    {facts.agent?<IdentityAvatar identity={facts.agent} kind="agent" size={16}/>:<Icon name="message" size={13}/>}
    {!compact&&<>{facts.agent&&<span className="topic-chip-agent">{facts.agent.name}</span>}<span className="topic-chip-title">{facts.title}</span></>}
   </button>
  </HoverCardTrigger>
  <HoverCardContent><Details anchor={anchor} context={context}/></HoverCardContent>
 </HoverCard>;
}

/** The quiet line above a Mandala bubble saying which conversation it is about. */
export default function TopicLabel({anchors,compact,context}:{anchors:readonly TurnAnchor[];compact?:boolean;context:TopicContext}){
 const {text:t}=useLanguage();
 if(!anchors.length)return null;
 const [first,...rest]=anchors;
 return <div className="topic-label" data-compact={compact||undefined}>
  <Chip anchor={first} context={context} compact={compact}/>
  {rest.length>0&&<HoverCard>
   <HoverCardTrigger asChild><button type="button" className="topic-chip topic-chip-more" aria-label={t(`另有 ${rest.length} 段对话`,`${rest.length} more chats`)}>+{rest.length}</button></HoverCardTrigger>
   <HoverCardContent className="topic-more">{rest.map(anchor=><Chip key={anchor.conversationId} anchor={anchor} context={context}/>)}</HoverCardContent>
  </HoverCard>}
 </div>;
}

/** Under the user's message: where Mandala sent it. */
export function RoutedLine({anchors,context}:{anchors:readonly TurnAnchor[];context:TopicContext}){
 const {text:t}=useLanguage();
 if(!anchors.length)return null;
 const verb=anchors.every(anchor=>anchor.source==='followUp')?t('跟进','Followed up in'):t('交给','Handed to');
 return <div className="topic-route"><Icon name="arrowRight" size={13}/><span>{verb}</span>{anchors.map(anchor=><Chip key={anchor.conversationId} anchor={anchor} context={context}/>)}</div>;
}
