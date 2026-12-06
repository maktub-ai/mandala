import {useId, type ReactNode} from 'react';
import type {CollaborationHandoff, HandoffParty} from '../shared/collaboration-handoff';
import type {Agent, Config, Conversation} from '../shared/types';
import IdentityAvatar from './IdentityAvatar';
import Icon from './ui/Icon';
import StatusLabel from './ui/StatusLabel';
import {useLanguage} from './i18n';
import {occupancyLabel} from '../shared/conversation-state';
import './collaboration-handoff.css';

const states = {
  stopping: {zh:'正在撤回', en:'Withdrawing', tone:'warning', shape:'clock'},
  withdrawn: {zh:'已撤回', en:'Withdrawn', tone:'neutral', shape:'minus'},
  completed: {zh:'已完成', en:'Completed', tone:'success', shape:'check'},
  unconfirmed: {zh:'撤回待确认', en:'Withdrawal unconfirmed', tone:'warning', shape:'alert'},
  waiting: {zh:'待分配', en:'Awaiting assignment', tone:'neutral', shape:'ring'},
  assigning: {zh:'正在移交', en:'Transferring', tone:'active', shape:'clock'},
  transferred: {zh:'已转交', en:'Transferred', tone:'success', shape:'check'},
  incomplete: {zh:'转交未完成', en:'Transfer incomplete', tone:'danger', shape:'cross'},
} as const;

const headings = {
  stopping: ['正在调整分工','Adjusting the assignment'],
  withdrawn: ['本次委派','Assignment'],
  assigning: ['正在移交任务','Transferring the task'],
  transferred: ['分工变更','Assignment change'],
  failed: ['分工变更未完成','Assignment change incomplete'],
};

type ReceiptContext = {config:Config; chats:ReadonlyMap<string,Conversation>; onOpen:(path:string)=>void};

export function previousAssignmentState(handoff?:CollaborationHandoff) {
  if (!handoff) return undefined;
  if (handoff.previousCompleted) return 'completed';
  if (handoff.phase==='stopping') return 'stopping';
  if (handoff.phase==='failed' && !handoff.previousWithdrawn) return 'unconfirmed';
  return 'withdrawn';
}

export function handoffStatus(state:keyof typeof states,t:(zh:string,en:string)=>string) {
  const {zh,en,tone,shape}=states[state];
  return {label:t(zh,en),tone,shape,icon:'clock' as const};
}

export function handoffFailureReason(code:string|undefined,t:(zh:string,en:string)=>string) {
  switch(code) {
    case 'forbidden': return t('当前权限不允许这次变更。','Current permissions do not allow this change.');
    case 'specialist_unavailable': case 'runtime_disabled': return t('接收智能体暂时不可用。','The receiving Agent is unavailable.');
    case 'goal_not_active': return t('这个目标当前无法继续分派。','This goal is no longer active.');
    case 'collaboration_unavailable': return t('原委派当前无法变更。','The original assignment is no longer available to change.');
    default: return undefined;
  }
}

export function CollaborationReceiptRow({agent, name, detail, status, chat, linkLabel, onOpen}:{
  agent?:Agent; name:string; detail?:string | null; status:ReactNode; chat?:Conversation; linkLabel:string; onOpen:(path:string)=>void;
}) {
  const descriptionId = useId(), path = chat && '/?conversation='+encodeURIComponent(chat.id);
  const content = <>
    {agent ? <IdentityAvatar identity={agent} kind="agent" size={32}/> : <Icon name="agent" size={24}/>}
    <span className="handoff-party-copy"><strong>{name}</strong>{detail && <span>{detail}</span>}</span>
    <span className="handoff-party-state" id={descriptionId}>{status}</span>
    {path && <Icon name="chevronRight" size={15}/>}
  </>;
  return <li>{path ? <a className="handoff-party" href={path} aria-label={linkLabel} aria-describedby={descriptionId}
    onClick={event=>{if(event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)return;event.preventDefault();onOpen(path);}}>{content}</a>
    : <div className="handoff-party">{content}</div>}</li>;
}

/** `headless` drops the visible heading when a conversation label above already says what this is. */
export function CollaborationReceipt({title, label=title, children, footer, headless=false}:{title:string;label?:string;children:ReactNode;footer?:ReactNode;headless?:boolean}) {
  return <section className="turn-changes handoff-receipt" aria-label={label} aria-live="polite" data-headless={headless||undefined}>
    {!headless&&<h3>{title}</h3>}<ul>{children}</ul>{footer}
  </section>;
}

const occupancyStatus = {
  running: {tone:'active', shape:'play'},
  approval: {tone:'warning', shape:'alert'},
  unconfirmed: {tone:'warning', shape:'alert'},
} as const;

function PartyRow({party, fallback, detail, state, live=false, config, chats, onOpen}:ReceiptContext & {
  party:HandoffParty; fallback:string; detail?:string; state:keyof typeof states;
  /** Once the transfer is done, the receiving chat's own state is the truth. */
  live?:boolean;
}) {
  const {text:t} = useLanguage();
  const agent = config.agents.find(item=>item.id===party.agentId);
  const name = agent?.name || party.agentName || fallback;
  // The current workspace index is filtered by conversation read permission, including archived chats.
  const chat = party.conversationId ? chats.get(party.conversationId) : undefined;
  const occupied = live && chat && chat.status!=='idle' ? occupancyStatus[chat.status] : undefined;
  const status = occupied && chat ? {...occupied, icon:'clock' as const, label:occupancyLabel(chat.status, chat.lastOutcome, t)} : handoffStatus(state,t);
  return <CollaborationReceiptRow agent={agent} name={name} detail={detail || chat?.title} chat={chat} onOpen={onOpen}
    linkLabel={t(`查看${name}的对话`,`Open chat with ${name}`)}
    status={<StatusLabel filled icon={status.icon} tone={status.tone} shape={status.shape}>{status.label}</StatusLabel>}/>;
}

export default function CollaborationHandoffReceipt({handoff, ...context}:ReceiptContext & {handoff:CollaborationHandoff}) {
  const {text:t} = useLanguage();
  const {phase} = handoff, heading = headings[phase];
  const fromState = previousAssignmentState(handoff) ?? 'unconfirmed';
  const toState = phase==='failed' ? 'incomplete' : phase==='transferred' || phase==='assigning' ? phase : 'waiting';
  const failure = phase==='failed' && (handoffFailureReason(handoff.errorCode,t) ?? t('请在主对话核对当前分工。','Check the current assignment in the main chat.'));
  return <CollaborationReceipt title={t(heading[0],heading[1])} label={t('分工变更','Assignment change')}
    footer={failure && <p className="handoff-failure">{failure}</p>}>
      <PartyRow {...context} party={handoff.from} fallback={t('原执行智能体','Previous Agent')} state={fromState} detail={handoff.taskTitle}/>
      {handoff.action==='reassign' && handoff.to && <PartyRow {...context} party={handoff.to} fallback={t('接收智能体','Receiving Agent')} state={toState} live={phase==='transferred'}
        detail={phase==='stopping' ? t('等待原委派结束','Waiting for the original assignment to stop') : undefined}/>}
  </CollaborationReceipt>;
}
