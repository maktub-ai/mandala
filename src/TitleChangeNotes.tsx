import type {DisplayEvent} from '../shared/types';
import {useLanguage} from './i18n';
import './title-change-notes.css';

type TitleChange = {title:string;previous:string|null;by:'agent'|'user_request'};

/** A quiet line where an Agent renamed this chat, so a title change is never silent. */
export default function TitleChangeNotes({events}:{events:DisplayEvent[]}){
 const {text:t}=useLanguage();
 const changes=events.flatMap(event=>{const change=event.kind==='metadata'&&(event.data as {titleChange?:TitleChange}).titleChange;return change&&typeof change.title==='string'?[{id:event.id,...change}]:[];});
 return <>{changes.map(change=><p key={change.id} className="title-change-note" title={change.previous?t('原标题：','Previous title: ')+change.previous:undefined}>
  {t('标题已改为','Title changed to')} <q>{change.title}</q>
 </p>)}</>;
}
