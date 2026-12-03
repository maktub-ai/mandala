import { useLanguage } from './i18n';
import BrandMark from './ui/BrandMark';

/**
 * The Mandala main chat opens with Mandala speaking first. The opening is written by the host,
 * not the model, so it appears instantly and always reads the same. The starters are things a
 * user would actually say; how Mandala handles them lives in its own instructions and Skills.
 */
export default function MandalaWelcome({name,teamEmpty,tools=[],disabled,hasDraft,onPrepare,onSend}:{
  name:string;teamEmpty:boolean;tools?:string[];disabled:boolean;hasDraft:boolean;
  onPrepare:(text:string)=>void;onSend:(text:string)=>void;
}) {
  const {text:l,language}=useLanguage();
  // With no team yet and tools whose usage history Mandala can read, building the team is the first step.
  const teamFirst=teamEmpty&&tools.length>0,toolList=tools.join(language==='zh-CN'?'、':', ');
  const buildTeam=l(`帮我组建团队：先看看我最近在 ${toolList} 里做过哪些项目，再按业务给我一份 Project 和 Agent 草案，我确认后再创建。`,`Help me build my team: first look at which projects I worked on recently in ${toolList}, then draft Projects and Agents by business area. Create nothing until I confirm.`);
  const starters:{label:string;text:string;send:boolean}[]=[
    {label:l('交给你一件事…','Hand you something…'),text:l('帮我','Please '),send:false},
    ...(teamFirst
      ?[{label:l('我先说说我的工作','Let me describe my work first'),text:l('我想先说说我的工作，再请你按业务帮我组建团队。','I want to describe my work first, then have you build my team by business area.'),send:true}]
      :[{label:l('帮我梳理手上的工作','Help me sort out my work'),text:l('帮我梳理手上的工作','Help me sort out my work'),send:true}]),
    {label:l('你能做什么？','What can you do?'),text:l('你能做什么？','What can you do?'),send:true},
  ];
  return <section className="mandala-welcome" aria-label={l(`${name} 开场白`,`${name} introduction`)}>
    <div className="mandala-welcome-message">
      <BrandMark/>
      <div className="mandala-welcome-bubble">
        <p>{l(`你好，我是 ${name}。`,`Hi, I'm ${name}.`)}</p>
        <p>{l('把手上的事告诉我，我会找合适的人去做，进展和结果都回到这里，最后由你来验收。','Tell me what is on your plate. I will find the right one to do it, bring progress and results back here, and you decide when it is done.')}</p>
        <p>{teamFirst
          ?l(`你已经接入了 ${toolList}。先让我看看你平时用它们在做什么，帮你把团队搭起来？`,`You have connected ${toolList}. Shall I look at what you usually do with them and set up your team?`)
          :teamEmpty
          ?l('还没有建 Agent 也没关系，先交给我一件具体的事试试。','No Agents yet? That is fine. Start by handing me one concrete thing.')
          :l('想推进哪件事，直接说就行。','Just say what you want to move forward.')}</p>
      </div>
    </div>
    {teamFirst&&<button type="button" className="mandala-welcome-lead" disabled={disabled||hasDraft} onClick={()=>onSend(buildTeam)}>
      <strong>{l('帮我组建团队','Build my team')}</strong>
      <span>{l(`看你最近 90 天在 ${toolList} 里做过哪些项目：只读目录和次数，不读对话内容。按业务出一份草案，你确认后才创建。目前只能读取 Claude Code、Codex、OMP 的使用记录，其他工具的工作可以用「我先说说我的工作」口述。`,`Looks at which projects you worked on in ${toolList} over the last 90 days, reading only folders and session counts, never conversation content. Drafts a team by business area; nothing is created until you confirm. Only Claude Code, Codex and OMP history can be read for now; describe work in other tools with "Let me describe my work first".`)}</span>
    </button>}
    <div className="mandala-welcome-starters" role="group" aria-label={l('开始方式','Ways to start')}>
      {starters.map(item=><button key={item.label} type="button" className="mandala-welcome-starter" disabled={disabled||hasDraft}
        onClick={()=>item.send?onSend(item.text):onPrepare(item.text)}>{item.label}</button>)}
    </div>
    {hasDraft&&<p className="mandala-welcome-hint">{l('输入框里已有草稿，直接发送即可。','You already have a draft. Send it when ready.')}</p>}
  </section>;
}
