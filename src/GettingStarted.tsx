import RuntimeSetup, { RuntimeProbeSummary } from './RuntimeSetup';
import RuntimeEvidenceBadge from './RuntimeEvidenceBadge';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Cli, Config } from '../shared/types';
import { enabledRuntimes, runtimeIds, runtimeLabel, supportsSystemTasks } from '../shared/runtimes';
import { api } from './api';
import { useLanguage } from './i18n';
import { canSuggestRuntime, loginCommand, scanRuntimes, type RuntimeProbe } from './onboarding';
import Button from './ui/Button';
import BrandMark from './ui/BrandMark';
import Icon from './ui/Icon';
import RuntimeIcon from './ui/RuntimeIcon';
import StatusLabel from './ui/StatusLabel';
import Disclosure from './ui/Disclosure';
import './getting-started.css';

type RuntimeInfo = { nodeVersion: string; nodeSupported: boolean; minimumNodeVersion: string };

/** Claude Code and Codex first, then runtimes that can host Mandala's own work. */
const preference = (cli: Cli) => cli === 'claude' ? 0 : cli === 'codex' ? 1 : supportsSystemTasks(cli) ? 2 : 3;

/**
 * First use has exactly one decision: which AI coding tool on this computer does the work.
 * Then the user lands in the Mandala main chat. Nothing runs until they send.
 */
export default function GettingStarted({ config, onOpenPath, onStart }: {
  config: Config;
  onOpenPath: (path: string) => void;
  onStart: (cli: Cli) => Promise<void>;
}) {
  const { text: localize } = useLanguage(), l = (zh: string, en: string) => localize(zh, en);
  const [probes, setProbes] = useState<Partial<Record<Cli, RuntimeProbe>>>({});
  const [errors, setErrors] = useState<string[]>([]);
  const [round, setRound] = useState(0);
  const [chosen, setChosen] = useState<Cli | ''>('');
  const picked = useRef(false);
  const [busy, setBusy] = useState(false), [actionError, setActionError] = useState('');
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  const enabled = enabledRuntimes(config);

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
  const recommended = ready.find(cli => canSuggestRuntime(probes[cli]));
  const allFailed = !scanning && runtimeIds.every(cli => probes[cli] === null);
  const nothingFound = !scanning && found.length === 0;

  // Preselect the recommended tool once detection settles; never override a user choice.
  useEffect(() => {
    if (picked.current) { if (chosen && probes[chosen] && probes[chosen]?.status !== 'ready') setChosen(''); return; }
    if (!scanning) setChosen(recommended ?? '');
  }, [probes]);
  const choose = (cli: Cli) => { picked.current = true; setChosen(cli); setActionError(''); };
  const rescan = () => { picked.current = false; setChosen(''); setRound(value => value + 1); };
  const start = async () => {
    if (!chosen || busy) return;
    setBusy(true); setActionError('');
    try { await onStart(chosen); }
    catch (reason) { setActionError((reason as Error).message); }
    finally { setBusy(false); }
  };
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key) || !ready.length) return;
    event.preventDefault();
    const index = chosen ? ready.indexOf(chosen) : -1, step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
    const next = ready[(index + step + ready.length) % ready.length];
    choose(next); event.currentTarget.querySelector<HTMLElement>(`[data-runtime-choice="${next}"]`)?.focus();
  };

  return <section className="getting-started" aria-label={l('开始使用 Mandala', 'Get started with Mandala')}>
    <header className="getting-started-hero">
      <BrandMark/>
      <h1>{l('欢迎使用 Mandala', 'Welcome to Mandala')}</h1>
      <p>{l('多线程工作者的 AI 总控台。', 'The AI control room for multithreaded work.')}<br/>{l('你说一次，Mandala 找人去做，并盯到完成。', 'Say it once. Mandala finds someone to do it and follows it to done.')}</p>
    </header>

    <div className="getting-started-body">
      {nothingFound
        ? <p className="getting-started-lead" role="status">{allFailed ? l('检测没有完成，请重新检测。', 'The check did not finish. Try again.') : l('没有找到可用的 AI 编程工具。安装并登录下面任意一个后重新检测；装在非默认位置时可以手动配置。', 'No AI coding tool was found. Install and sign in to any tool below, then check again. If one lives in a custom location, configure it manually.')}</p>
        : <p className="getting-started-lead">{l('Mandala 用你电脑上的 AI 编程工具干活：', 'Mandala works through the AI coding tools on your computer:')}</p>}

      {scanning && found.length === 0 && <div className="getting-started-scan"><span role="status"><StatusLabel icon="clock">{l(`正在查找本机的 AI 编程工具… ${checked}/${runtimeIds.length}`, `Looking for AI coding tools on this computer… ${checked}/${runtimeIds.length}`)}</StatusLabel></span></div>}

      {found.length > 0 && <div className="getting-started-choices" role="radiogroup" aria-label={l('选择执行工具', 'Choose a tool')} onKeyDown={moveFocus}>
        {found.map(cli => {
          const probe = probes[cli]!, canStart = probe.status === 'ready', selected = chosen === cli;
          return <button key={cli} type="button" role="radio" aria-checked={selected} aria-disabled={!canStart || undefined} data-runtime-choice={cli}
            tabIndex={selected || (!chosen && cli === ready[0]) ? 0 : -1} className="getting-started-choice" onClick={() => canStart && choose(cli)}>
            <span className="getting-started-radio" aria-hidden="true"/>
            <RuntimeIcon cli={cli} size={20}/>
            <span className="getting-started-choice-text">
              <strong>{runtimeLabel(cli)}</strong>
              {canStart && probe.version && <span>{probe.version}</span>}
              {probe.status === 'unavailable' ? <RuntimeProbeSummary status={probe}/> : !canStart && (probe.diagnostics?.auth === 'configuration-required'
                ? <span>{l('在它自己的设置里完成配置，然后重新检测', 'Finish setup in the tool itself, then check again')}</span>
                : <span>{l('在终端运行 ', 'Run ')}<code>{loginCommand(cli)}</code>{l(' 登录，然后重新检测', ' to sign in, then check again')}</span>)}
            </span>
            {cli === recommended && <span className="getting-started-tag">{l('推荐', 'Recommended')}</span>}
            <RuntimeEvidenceBadge status={probe}/>
          </button>;
        })}
        {!scanning && found.some(cli => probes[cli]?.status !== 'ready') && <button type="button" className="getting-started-link getting-started-recheck" onClick={rescan}>{l('处理好了，重新检测', 'Fixed it? Check again')}</button>}
        {scanning && <span className="getting-started-scan-more" role="status">{l(`还在检测其他工具… ${checked}/${runtimeIds.length}`, `Still checking other tools… ${checked}/${runtimeIds.length}`)}</span>}
      </div>}

      {errors.length > 0 && nothingFound && <p role="alert">{errors[0]}</p>}

      <div className="getting-started-actions">
        {nothingFound
          ? <><Button variant="primary" onClick={() => onOpenPath('/settings/runtimes')}><Icon name="settings" size={14}/>{l('手动配置', 'Configure manually')}</Button>
            <Button variant="ghost" onClick={rescan}><Icon name="refresh" size={14}/>{l('重新检测', 'Check again')}</Button></>
          : <Button variant="primary" disabled={!chosen || busy} busy={busy} onClick={() => void start()}>
            {chosen || scanning ? l('开始使用', 'Get started') : l('先选一个工具', 'Pick a tool first')}<Icon name="arrowRight" size={14}/>
          </Button>}
      </div>
      {actionError && <p role="alert">{actionError}</p>}

      {!scanning && <div className="getting-started-footer">
        {missing.length > 0 && <Disclosure open={nothingFound || undefined} className="getting-started-missing" title={nothingFound ? l(`支持的工具（${missing.length}）`, `Supported tools (${missing.length})`) : l('没找到我的工具', 'My tool is not listed')}>
          <ul>{missing.map(cli => <li key={cli}><RuntimeIcon cli={cli} size={16}/><span>{runtimeLabel(cli)}</span>
            <RuntimeSetup cli={cli} status={probes[cli]}/>
            <a href={'/settings/runtimes/new?runtime=' + cli} onClick={event => { event.preventDefault(); onOpenPath('/settings/runtimes/new?runtime=' + cli); }}>{l('手动配置', 'Configure')}</a></li>)}</ul>
          {!nothingFound && <Button size="sm" variant="ghost" onClick={rescan}><Icon name="refresh" size={14}/>{l('重新检测', 'Check again')}</Button>}
        </Disclosure>}
        {!nothingFound && <p className="getting-started-note">{l('之后可以在 设置 › Mandala 更换。', 'You can change this later in Settings › Mandala.')}</p>}
      </div>}

      {runtime && !runtime.nodeSupported && <p role="alert" className="getting-started-runtime">{l('Mandala 运行环境需要修复：', 'The Mandala runtime needs repair: ')}<code>{runtime.nodeVersion}</code>{l(`（需要 ≥ ${runtime.minimumNodeVersion}）。请更新 Mandala。`, ` (requires ≥ ${runtime.minimumNodeVersion}). Update Mandala.`)}</p>}
    </div>
  </section>;
}
