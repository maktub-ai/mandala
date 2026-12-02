import { useLanguage } from './i18n';
import BrandMark from './ui/BrandMark';

/**
 * The Mandala main chat opens with Mandala speaking first. The opening is written by the host,
 * not the model, so it appears instantly and always reads the same. The starters are things a
 * user would actually say; how Mandala handles them lives in its own instructions and Skills.
 */
export default function MandalaWelcome({name,teamEmpty,disabled,hasDraft,onPrepare,onSend}:{
  name:string;teamEmpty:boolean;disabled:boolean;hasDraft:boolean;
  onPrepare:(text:string)=>void;onSend:(text:string)=>void;
}) {
  const {text:l}=useLanguage();
  const starters:{label:string;text:string;send:boolean}[]=[
    {label:l('交给你一件事…','Hand you something…'),text:l('帮我','Please '),send:false},
    {label:l('帮我梳理手上的工作','Help me sort out my work'),text:l('帮我梳理手上的工作','Help me sort out my work'),send:true},
    {label:l('你能做什么？','What can you do?'),text:l('你能做什么？','What can you do?'),send:true},
  ];
  return <section className="mandala-welcome" aria-label={l(`${name} 开场白`,`${name} introduction`)}>
    <div className="mandala-welcome-message">
      <BrandMark/>
      <div className="mandala-welcome-bubble">
        <p>{l(`你好，我是 ${name}。`,`Hi, I'm ${name}.`)}</p>
        <p>{l('把手上的事告诉我，我会找合适的人去做，进展和结果都回到这里，最后由你来验收。','Tell me what is on your plate. I will find the right one to do it, bring progress and results back here, and you decide when it is done.')}</p>
        <p>{teamEmpty
          ?l('还没有建 Agent 也没关系，先交给我一件具体的事试试。','No Agents yet? That is fine. Start by handing me one concrete thing.')
          :l('想推进哪件事，直接说就行。','Just say what you want to move forward.')}</p>
      </div>
    </div>
    <div className="mandala-welcome-starters" role="group" aria-label={l('开始方式','Ways to start')}>
      {starters.map(item=><button key={item.label} type="button" className="mandala-welcome-starter" disabled={disabled||hasDraft}
        onClick={()=>item.send?onSend(item.text):onPrepare(item.text)}>{item.label}</button>)}
    </div>
    {hasDraft&&<p className="mandala-welcome-hint">{l('输入框里已有草稿，直接发送即可。','You already have a draft. Send it when ready.')}</p>}
  </section>;
}
