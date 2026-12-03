import RuntimeSetup, { RuntimeProbeSummary } from './RuntimeSetup';
import RuntimeEvidenceBadge from './RuntimeEvidenceBadge';
import { useEffect, useRef, useState } from 'react';
import type { Cli, Config, ModelChoice } from '../shared/types';
import { enabledRuntimes, runtimeIds, runtimeLabel, supportsSystemTasks } from '../shared/runtimes';
import { api } from './api';
import { useLanguage } from './i18n';
import { canSuggestRuntime, loginCommand, registeredRuntimes, scanRuntimes, type RuntimeProbe, type SetupChoices } from './onboarding';
import Button from './ui/Button';
import BrandMark from './ui/BrandMark';
import Icon from './ui/Icon';
import RuntimeIcon from './ui/RuntimeIcon';
import StatusLabel from './ui/StatusLabel';
import Disclosure from './ui/Disclosure';
import Select from './ui/Select';
import ModelCatalogPicker, { type ModelCatalog } from './ModelCatalogPicker';
import { EffortSelect } from './AgentEffortPicker';
import { effortModel, type ReasoningEffort } from '../shared/chat-input';
import './getting-started.css';

type RuntimeInfo = { nodeVersion: string; nodeSupported: boolean; minimumNodeVersion: string };
type Step = 1 | 2 | 3;

/** Claude Code and Codex first, then runtimes that can host Mandala's own work. */
const preference = (cli: Cli) => cli === 'claude' ? 0 : cli === 'codex' ? 1 : supportsSystemTasks(cli) ? 2 : 3;

/**
 * First-use setup in three steps, each with a recommended answer:
 * 1. which AI coding tools on this computer to connect,
 * 2. which tool and model Mandala uses, and which tool and model background system tasks use,
 * 3. whether memory and automatic titles run.
 * Everything is saved together on "Get started"; nothing runs until the user sends a message.
 */
/** Reads one tool's model catalog; a new tool or a refresh starts a fresh read. */
function useModelCatalog(cli: Cli | '', path: (cli: Cli) => string): { catalog: ModelCatalog; refresh: () => void } {
  const [catalog, setCatalog] = useState<ModelCatalog>({ choices: [], loading: false, error: '' });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!cli) { setCatalog({ choices: [], loading: false, error: '' }); return; }
    let active = true;
    setCatalog({ choices: [], loading: true, error: '' });
    void api<ModelChoice[]>(path(cli))
      .then(choices => { if (active) setCatalog({ choices, loading: false, error: '' }); })
      .catch(reason => { if (active) setCatalog({ choices: [], loading: false, error: (reason as Error).message }); });
    return () => { active = false; };
  }, [cli, round]);
  return { catalog, refresh: () => setRound(value => value + 1) };
}

export default function GettingStarted({ config, onOpenPath, onStart }: {
  config: Config;
  onOpenPath: (path: string) => void;
  onStart: (choices: SetupChoices) => Promise<void>;
}) {
  const { text: localize, language, setLanguage } = useLanguage(), l = (zh: string, en: string) => localize(zh, en);
  const [probes, setProbes] = useState<Partial<Record<Cli, RuntimeProbe>>>({});
  const [errors, setErrors] = useState<string[]>([]);
  const [round, setRound] = useState(0);
  const [step, setStep] = useState<Step>(1);
  const [selected, setSelected] = useState<Set<Cli>>(new Set());
  const touched = useRef(false);
  const [mandalaCli, setMandalaCli] = useState<Cli | ''>(''), [systemCli, setSystemCli] = useState<Cli | ''>('');
  const roles = useRef(false);
  const [mandalaModel, setMandalaModel] = useState(''), [systemModel, setSystemModel] = useState('');
  const [mandalaEffort, setMandalaEffort] = useState<ReasoningEffort>(), [systemEffort, setSystemEffort] = useState<ReasoningEffort>();
  const [memory, setMemory] = useState(config.system?.memory?.request?.generate !== false);
  const [titles, setTitles] = useState(config.system?.automaticTitles === true);
  const [busy, setBusy] = useState(false), [actionError, setActionError] = useState('');
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  const enabled = enabledRuntimes(config), registered = registeredRuntimes(config);

  useEffect(() => { let active = true; void api<{ runtime?: RuntimeInfo }>('/status').then(value => { if (active) setRuntime(value.runtime); }).catch(() => {}); return () => { active = false; }; }, []);
  useEffect(() => {
    setProbes({}); setErrors([]);
    return scanRuntimes((cli, status, error) => {
      setProbes(current => ({ ...current, [cli]: status }));
      if (error) setErrors(current => [...current, error]);
    }, enabled);
  }, [round]);

  // A tool that is installed but failed a check (old version, broken bridge, failed handshake) is
  // still the user's tool: list it with the reason instead of hiding it among the absent ones.
  const installed = (cli: Cli) => { const probe = probes[cli]; return probe?.status === 'unavailable' && !!probe.diagnostics && (probe.diagnostics.executable !== 'missing' || !!probe.diagnostics.requiredDependency); };
  const rank = (cli: Cli) => probes[cli]?.status === 'ready' ? 0 : probes[cli]?.status === 'login-required' ? 1 : 2;
  const order = (list: Cli[]) => [...list].sort((a, b) => rank(a) - rank(b) || preference(a) - preference(b) || Number(!enabled.includes(a)) - Number(!enabled.includes(b)) || runtimeLabel(a).localeCompare(runtimeLabel(b)));
  const checked = runtimeIds.filter(cli => probes[cli] !== undefined).length, scanning = checked < runtimeIds.length;
  const found = order(runtimeIds.filter(cli => probes[cli]?.status === 'ready' || probes[cli]?.status === 'login-required' || installed(cli)));
  const missing = runtimeIds.filter(cli => !installed(cli) && (probes[cli]?.status === 'unavailable' || probes[cli] === null));
  const ready = found.filter(cli => probes[cli]?.status === 'ready');
  const allFailed = !scanning && runtimeIds.every(cli => probes[cli] === null);
  const nothingFound = !scanning && found.length === 0;

  // Connected tools, in recommendation order. Already registered tools stay connected.
  const connected = ready.filter(cli => selected.has(cli) || registered.includes(cli));
  const recommendedFor = (list: Cli[]) => list.find(cli => canSuggestRuntime(probes[cli])) ?? list[0] ?? '';
  const systemChoices = connected.filter(supportsSystemTasks);

  // Check every ready tool once detection settles; never undo the user's own choices.
  useEffect(() => { if (!scanning && !touched.current) setSelected(new Set(ready)); }, [probes]);
  // Keep role choices valid as the connected set changes; recommend until the user picks.
  useEffect(() => {
    if (!roles.current || !connected.includes(mandalaCli as Cli)) setMandalaCli(recommendedFor(connected));
    if (systemCli && !systemChoices.includes(systemCli)) setSystemCli('');
  }, [connected.join(','), probes]);

  const toggle = (cli: Cli) => {
    if (probes[cli]?.status !== 'ready' || registered.includes(cli)) return;
    touched.current = true; setActionError('');
    setSelected(current => { const next = new Set(current); if (next.has(cli)) next.delete(cli); else next.add(cli); return next; });
  };
  const rescan = () => { touched.current = false; setRound(value => value + 1); };
  // Background tasks follow Mandala when it can run them, otherwise the first capable connected tool.
  const effectiveSystem: Cli | null = systemCli || (mandalaCli && supportsSystemTasks(mandalaCli) ? mandalaCli : systemChoices[0] ?? null);
  // Models drive cost, so both roles pick one here; each catalog follows its tool.
  const mandalaCatalog = useModelCatalog(step !== 1 ? mandalaCli : '', mandala => '/models?' + new URLSearchParams({ cli: mandala, ...(config.mandala?.agentId ? { agentId: config.mandala.agentId } : {}) }));
  const systemCatalog = useModelCatalog(step !== 1 ? effectiveSystem ?? '' : '', cli => '/models?scope=system&cli=' + cli);
  useEffect(() => setMandalaModel(''), [mandalaCli]);
  useEffect(() => setSystemModel(''), [effectiveSystem]);
  useEffect(() => setMandalaEffort(undefined), [mandalaCli, mandalaModel]);
  useEffect(() => setSystemEffort(undefined), [effectiveSystem, systemModel]);
  // Mandala's effort is bound to a model; the native default model stands in when none is picked.
  const mandalaEffortModel = effortModel(mandalaCatalog.catalog.choices, mandalaModel)?.id;
  const finish = async (choices: Partial<SetupChoices> = {}) => {
    const mandala = choices.mandala ?? mandalaCli;
    if (!mandala || busy) return;
    setBusy(true); setActionError('');
    const memoryLanguage = language === 'zh-CN' || language === 'en' ? language : undefined;
    try { await onStart({ runtimes: connected, mandala, system: effectiveSystem, memory, titles, language: memoryLanguage,
      ...(mandalaModel && mandala === mandalaCli ? { mandalaModel } : {}), ...(systemModel && effectiveSystem ? { systemModel } : {}),
      ...(mandalaEffort && mandalaCli && mandala === mandalaCli && mandalaEffortModel ? { mandalaEffort: { cli: mandalaCli, model: mandalaEffortModel, effort: mandalaEffort } } : {}),
      ...(systemEffort && effectiveSystem ? { systemEffort } : {}), ...choices }); }
    catch (reason) { setActionError((reason as Error).message); }
    finally { setBusy(false); }
  };
  // Even with one connected tool the second step stays: the models are still the user's call.
  const next = () => setStep(step === 1 ? 2 : 3);
  const back = () => setStep(step === 3 ? 2 : 1);
  const steps = 3, position = step;
  const toolName = (cli: Cli | '' | null) => cli ? runtimeLabel(cli) : '';
  const languages = [{ value: 'zh-CN', label: '中文' }, { value: 'en', label: 'English' }];

  return <section className="getting-started" aria-label={l('开始使用 Mandala', 'Get started with Mandala')}>
    <div className="getting-started-top">
      <span className="getting-started-progress" aria-label={l(`第 ${position} 步，共 ${steps} 步`, `Step ${position} of ${steps}`)}>
        {Array.from({ length: steps }, (_, index) => <span key={index} data-done={index < position || undefined}/>)}
        <small>{position} / {steps}</small>
      </span>
      <div className="getting-started-language" role="radiogroup" aria-label={l('界面语言', 'Interface language')}>
        <Icon name="globe" size={14}/>
        {languages.map(item => <button key={item.value} type="button" role="radio" aria-checked={language === item.value} onClick={() => setLanguage(item.value)}>{item.label}</button>)}
      </div>
    </div>

    {step === 1 && <>
      <header className="getting-started-hero">
        <BrandMark/>
        <h1>{l('欢迎使用 Mandala', 'Welcome to Mandala')}</h1>
        <p>{l('多线程工作者的 AI 总控台。', 'The AI control room for multithreaded work.')}<br/>{l('你说一次，Mandala 找人去做，并盯到完成。', 'Say it once. Mandala finds someone to do it and follows it to done.')}</p>
      </header>
      <div className="getting-started-body">
        <h2>{l('接入哪些 AI 编程工具', 'Which AI coding tools to connect')}</h2>
        {nothingFound
          ? <p className="getting-started-lead" role="status">{allFailed ? l('检测没有完成，请重新检测。', 'The check did not finish. Try again.') : l('没有找到可用的 AI 编程工具。安装并登录下面任意一个后重新检测；装在非默认位置时可以手动配置。', 'No AI coding tool was found. Install and sign in to any tool below, then check again. If one lives in a custom location, configure it manually.')}</p>
          : <p className="getting-started-lead">{l('Mandala 用你电脑上的这些工具干活。勾选的会被接入，之后 Agent 和对话都可以用。', 'Mandala works through these tools on your computer. Checked tools are connected and available to Agents and chats.')}</p>}

        {scanning && found.length === 0 && <div className="getting-started-scan"><span role="status"><StatusLabel icon="clock">{l(`正在查找本机的 AI 编程工具… ${checked}/${runtimeIds.length}`, `Looking for AI coding tools on this computer… ${checked}/${runtimeIds.length}`)}</StatusLabel></span></div>}

        {found.length > 0 && <div className="getting-started-choices" role="group" aria-label={l('接入的工具', 'Connected tools')}>
          {found.map(cli => {
            const probe = probes[cli]!, canUse = probe.status === 'ready', locked = canUse && registered.includes(cli), on = canUse && (selected.has(cli) || locked);
            return <button key={cli} type="button" role="checkbox" aria-checked={on} aria-disabled={!canUse || locked || undefined} data-runtime-choice={cli}
              className="getting-started-choice" onClick={() => toggle(cli)}>
              <span className="getting-started-check" aria-hidden="true">{on && <Icon name="check" size={11}/>}</span>
              <RuntimeIcon cli={cli} size={20}/>
              <span className="getting-started-choice-text">
                <strong>{runtimeLabel(cli)}</strong>
                {canUse && (locked ? <span>{l('已接入', 'Already connected')}{probe.version ? ' · ' + probe.version : ''}</span> : probe.version && <span>{probe.version}</span>)}
                {probe.status === 'unavailable' ? <RuntimeProbeSummary status={probe}/> : !canUse && (probe.diagnostics?.auth === 'configuration-required'
                  ? <span>{l('在它自己的设置里完成配置，然后重新检测', 'Finish setup in the tool itself, then check again')}</span>
                  : <span>{l('在终端运行 ', 'Run ')}<code>{loginCommand(cli)}</code>{l(' 登录，然后重新检测', ' to sign in, then check again')}</span>)}
              </span>
              <RuntimeEvidenceBadge status={probe}/>
            </button>;
          })}
          {scanning && <span className="getting-started-scan-more" role="status">{l(`还在检测其他工具… ${checked}/${runtimeIds.length}`, `Still checking other tools… ${checked}/${runtimeIds.length}`)}</span>}
        </div>}
        {!scanning && found.some(cli => probes[cli]?.status !== 'ready') && <button type="button" className="getting-started-link getting-started-recheck" onClick={rescan}>{l('处理好了，重新检测', 'Fixed it? Check again')}</button>}

        {errors.length > 0 && nothingFound && <p role="alert">{errors[0]}</p>}

        <div className="getting-started-actions">
          {nothingFound
            ? <><Button variant="primary" onClick={() => onOpenPath('/settings/runtimes')}><Icon name="settings" size={14}/>{l('手动配置', 'Configure manually')}</Button>
              <Button variant="ghost" onClick={rescan}><Icon name="refresh" size={14}/>{l('重新检测', 'Check again')}</Button></>
            : <>
              <Button disabled={!connected.length || busy || scanning} busy={busy} onClick={() => void finish()}>{l('按推荐设置直接开始', 'Start with recommended settings')}</Button>
              <Button variant="primary" disabled={!connected.length || busy || scanning} onClick={next}>{connected.length || scanning ? l('下一步', 'Next') : l('先勾选一个工具', 'Check a tool first')}<Icon name="arrowRight" size={14}/></Button>
            </>}
        </div>

        {!scanning && missing.length > 0 && <div className="getting-started-footer">
          <Disclosure open={nothingFound || undefined} className="getting-started-missing" title={nothingFound ? l(`支持的工具（${missing.length}）`, `Supported tools (${missing.length})`) : l('没找到我的工具', 'My tool is not listed')}>
            <ul>{missing.map(cli => <li key={cli}><RuntimeIcon cli={cli} size={16}/><span>{runtimeLabel(cli)}</span>
              <RuntimeSetup cli={cli} status={probes[cli]}/>
              <a href={'/settings/runtimes/new?runtime=' + cli} onClick={event => { event.preventDefault(); onOpenPath('/settings/runtimes/new?runtime=' + cli); }}>{l('手动配置', 'Configure')}</a></li>)}</ul>
            {!nothingFound && <Button size="sm" variant="ghost" onClick={rescan}><Icon name="refresh" size={14}/>{l('重新检测', 'Check again')}</Button>}
          </Disclosure>
        </div>}
      </div>
    </>}

    {step === 2 && <div className="getting-started-body">
      <h2 className="getting-started-title">{l('谁用哪个工具', 'Who uses which tool')}</h2>
      <p className="getting-started-lead">{l('只能从刚才接入的工具里选。之后都可以在设置里换。', 'Choose from the tools you just connected. You can change these later in Settings.')}</p>
      <div className="getting-started-field">
        <strong id="setup-mandala-cli">{l('Mandala 自己', 'Mandala itself')}</strong>
        <p>{l('和你对话、拆分任务、派活、汇总结果。用你最常用、最强的那个。', 'Talks with you, breaks work down, hands it out and summarizes results. Use your most capable tool.')}</p>
        <Select ariaLabel={l('Mandala 使用的工具', 'Tool Mandala uses')} value={mandalaCli} onChange={value => { roles.current = true; setMandalaCli(value as Cli); }}
          options={connected.map(cli => ({ value: cli, label: runtimeLabel(cli) + (cli === recommendedFor(connected) ? l('（推荐）', ' (recommended)') : ''), icon: <RuntimeIcon cli={cli} size={18}/> }))}/>
        {mandalaCli && <ModelCatalogPicker ariaLabel={l('Mandala 使用的模型', 'Model Mandala uses')} catalog={mandalaCatalog.catalog} value={mandalaModel} onChange={setMandalaModel} onRefresh={mandalaCatalog.refresh}/>}
        {mandalaCli && <EffortSelect ariaLabel={l('Mandala 的思考强度', 'Mandala reasoning effort')} choices={mandalaCatalog.catalog.choices} loading={mandalaCatalog.catalog.loading} model={mandalaModel} value={mandalaEffort} onChange={setMandalaEffort}/>}
      </div>
      <div className="getting-started-field">
        <strong>{l('后台系统任务', 'Background system tasks')}</strong>
        <p>{l('整理记忆、起对话标题这类后台小活。跑得频繁，用量小一点的更合适。', 'Background chores such as organizing memory and naming chats. They run often, so a lighter tool can fit better.')}</p>
        {systemChoices.length
          ? <Select ariaLabel={l('后台系统任务使用的工具', 'Tool for background system tasks')} value={systemCli} onChange={value => setSystemCli(value as Cli | '')}
            options={[...(mandalaCli && supportsSystemTasks(mandalaCli) ? [{ value: '', label: l(`和 Mandala 相同（${toolName(mandalaCli)}）`, `Same as Mandala (${toolName(mandalaCli)})`), icon: <RuntimeIcon cli={mandalaCli} size={18}/> }] : []),
              ...systemChoices.filter(cli => cli !== mandalaCli || !supportsSystemTasks(mandalaCli)).map(cli => ({ value: cli, label: runtimeLabel(cli), icon: <RuntimeIcon cli={cli} size={18}/> }))]}/>
          : <p role="status">{l('接入的工具都不支持后台任务，记忆和自动标题会暂时不运行。', 'None of the connected tools can run background tasks, so memory and automatic titles will not run for now.')}</p>}
        {effectiveSystem && <ModelCatalogPicker ariaLabel={l('后台系统任务使用的模型', 'Model for background system tasks')} catalog={systemCatalog.catalog} value={systemModel} onChange={setSystemModel} onRefresh={systemCatalog.refresh}/>}
        {effectiveSystem && <EffortSelect ariaLabel={l('后台系统任务的思考强度', 'Reasoning effort for background system tasks')} choices={systemCatalog.catalog.choices} loading={systemCatalog.catalog.loading} model={systemModel} value={systemEffort} onChange={setSystemEffort}/>}
        {systemChoices.length > 0 && <small>{l('只列支持后台任务的工具。后台任务跑得频繁，选个便宜些的模型、低一点的思考强度能省不少用量。', 'Only tools that can run background tasks are listed. These run often, so a cheaper model and lower effort save quota.')}</small>}
      </div>
      <p className="getting-started-note">{l('新建 Agent 时默认先用 Mandala 的工具，每个 Agent 都可以单独改。', 'New Agents start with Mandala’s tool; each Agent can change it.')}</p>
      <div className="getting-started-actions">
        <Button onClick={back}>{l('上一步', 'Back')}</Button>
        <Button variant="primary" disabled={!mandalaCli} onClick={next}>{l('下一步', 'Next')}<Icon name="arrowRight" size={14}/></Button>
      </div>
    </div>}

    {step === 3 && <div className="getting-started-body">
      <h2 className="getting-started-title">{l('记忆和后台任务', 'Memory and background tasks')}</h2>
      <p className="getting-started-lead">{effectiveSystem
        ? l(`这些会在后台用「${toolName(effectiveSystem)}」运行，会产生模型用量。`, `These run in the background with ${toolName(effectiveSystem)} and use model quota.`)
        : l('接入的工具都不支持后台任务，下面的开关会在接入支持的工具后生效。', 'None of the connected tools can run background tasks; these switches apply once one is connected.')}</p>
      <label className="getting-started-switch">
        <input type="checkbox" role="switch" checked={memory} onChange={event => setMemory(event.target.checked)}/>
        <span><strong>{l('记忆', 'Memory')}</strong>
          <small>{l('从对话里记下你的偏好、项目约定和结论，下次自动带上，不用再交代。记忆按项目和 Agent 隔开，可以在记忆页查看、纠正或撤回。', 'Keeps your preferences, project conventions and conclusions from chats and brings them back next time. Memory is kept per Project and Agent, and you can review, correct or withdraw it on the Memory page.')}</small></span>
      </label>
      <label className="getting-started-switch">
        <input type="checkbox" role="switch" checked={titles} onChange={event => setTitles(event.target.checked)}/>
        <span><strong>{l('自动给对话起标题', 'Name chats automatically')}</strong>
          <small>{l('对话结束后起一个短标题，方便在侧栏里找。', 'Gives each chat a short title when it ends, so it is easy to find in the sidebar.')}</small></span>
      </label>
      {(language === 'zh-CN' || language === 'en') && <p className="getting-started-note getting-started-note-left">{l('记忆用中文写（跟随界面语言）。关掉记忆期间的新内容不会补记。', 'Memory is written in English (follows the interface language). Content from while memory is off is not added later.')}</p>}
      <div className="getting-started-actions">
        <Button onClick={back}>{l('上一步', 'Back')}</Button>
        <Button variant="primary" disabled={!mandalaCli || busy} busy={busy} onClick={() => void finish()}>{l('开始使用', 'Get started')}<Icon name="arrowRight" size={14}/></Button>
      </div>
      <p className="getting-started-note">{l('之后可在 设置 › 系统 和 设置 › 记忆 修改。', 'Change these later in Settings › System and Settings › Memory.')}</p>
    </div>}

    {actionError && <p role="alert">{actionError}</p>}
    {runtime && !runtime.nodeSupported && <p role="alert" className="getting-started-runtime">{l('Mandala 运行环境需要修复：', 'The Mandala runtime needs repair: ')}<code>{runtime.nodeVersion}</code>{l(`（需要 ≥ ${runtime.minimumNodeVersion}）。请更新 Mandala。`, ` (requires ≥ ${runtime.minimumNodeVersion}). Update Mandala.`)}</p>}
  </section>;
}
