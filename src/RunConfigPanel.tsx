import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { effortLabels, providerGroups, type ReasoningEffort } from '../shared/chat-input';
import type { ModelChoice } from '../shared/types';
import { useLanguage } from './i18n';
import Icon from './ui/Icon';

/** Past this many models a search field appears; the list itself always scrolls within a fixed height. */
const searchThreshold = 7;

/**
 * Model and reasoning effort in one panel: models are a direct list (searchable and grouped by
 * provider when the catalog is large), effort is a segmented control holding only the levels the
 * chosen model supports. The footer says what a change affects.
 */
export default function RunConfigPanel({ runtime, models, model, defaultModel, defaultTag, effort, efforts, loading, disabled, scope, action, onModel, onEffort }: {
  runtime: string; models: ModelChoice[]; model?: string; defaultModel?: string; defaultTag: string;
  effort?: ReasoningEffort | ''; efforts: ReasoningEffort[]; loading?: boolean; disabled?: boolean;
  scope: string; action?: { label: string; onClick: () => void; disabled?: boolean };
  onModel: (id: string) => void; onEffort: (effort: ReasoningEffort) => void;
}) {
  const { text: say, t } = useLanguage();
  const [query, setQuery] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const searchable = models.length > searchThreshold;
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? models.filter(item => [item.id, item.label, item.provider, item.description].some(value => value?.toLowerCase().includes(needle))) : models;
  }, [models, query]);
  const grouped = providerGroups(models);
  const groups = useMemo(() => {
    const result = new Map<string, ModelChoice[]>();
    for (const item of shown) { const key = grouped ? item.provider ?? '' : ''; result.set(key, [...(result.get(key) ?? []), item]); }
    return [...result];
  }, [shown, grouped]);
  // Keep the chosen model in view when a long list opens.
  useEffect(() => { list.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.scrollIntoView({ block: 'nearest' }); }, []);

  const moveFocus = (event: KeyboardEvent<HTMLElement>, selector: string, keys: [string, string]) => {
    if (!keys.includes(event.key)) return;
    const items = [...(event.currentTarget.querySelectorAll<HTMLElement>(selector))];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = items[Math.max(0, Math.min(items.length - 1, index + (event.key === keys[1] ? 1 : -1)))];
    if (next) { event.preventDefault(); next.focus(); }
  };

  return <div className="run-config" aria-busy={loading || undefined}>
    <div className="run-config-label"><span>{say('模型', 'Model')}</span><span>{runtime}</span></div>
    {searchable && <label className="run-config-search">
      <Icon name="search" size={14}/>
      <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={say(`搜索 ${models.length} 个模型`, `Search ${models.length} models`)} aria-label={say('搜索模型', 'Search models')}/>
    </label>}
    <div ref={list} className="run-config-models" role="radiogroup" aria-label={say('模型', 'Model')} onKeyDown={event => moveFocus(event, '[role="radio"]', ['ArrowUp', 'ArrowDown'])}>
      {loading && !models.length ? <p className="run-config-empty" role="status">{say('正在读取模型…', 'Loading models…')}</p>
        : !shown.length ? <p className="run-config-empty" role="status">{models.length ? say('没有匹配的模型。', 'No matching models.') : say('执行端没有返回模型列表。', 'The runtime returned no models.')}</p>
        : groups.map(([provider, items]) => <div key={provider} role="group" aria-label={provider || undefined}>
          {provider && <div className="run-config-group">{provider}</div>}
          {items.map(item => {
            const checked = item.id === model;
            return <button key={item.id} type="button" role="radio" data-value={item.id} aria-checked={checked} tabIndex={checked || (!model && item === shown[0]) ? 0 : -1}
              className="run-config-model" disabled={disabled} onClick={() => { if (!checked) onModel(item.id); }}>
              <span className="run-config-dot" aria-hidden="true"/>
              <span className="run-config-name">{item.label}{item.description && <small>{item.description}</small>}</span>
              {item.id === defaultModel && <span className="run-config-tag">{defaultTag}</span>}
            </button>;
          })}
        </div>)}
    </div>
    <div className="run-config-label"><span>{say('思考强度', 'Reasoning effort')}</span>{efforts.length > 0 && <span>{say('越高越慢、用量越多', 'Higher is slower and uses more')}</span>}</div>
    {efforts.length
      ? <div className="run-config-efforts" role="radiogroup" aria-label={say('思考强度', 'Reasoning effort')} onKeyDown={event => moveFocus(event, '[role="radio"]', ['ArrowLeft', 'ArrowRight'])}>
        {efforts.map(value => <button key={value} type="button" role="radio" data-value={value} aria-checked={value === effort} tabIndex={value === effort || (!effort && value === efforts[0]) ? 0 : -1}
          disabled={disabled} onClick={() => { if (value !== effort) onEffort(value); }}>{t(effortLabels[value])}</button>)}
      </div>
      : <p className="run-config-empty">{loading ? say('正在读取…', 'Loading…') : say('这个模型没有可调的思考强度。', 'This model has no adjustable reasoning effort.')}</p>}
    <div className="run-config-foot">
      <span>{scope}</span>
      {action && <button type="button" className="run-config-action" disabled={action.disabled || disabled} onClick={action.onClick}>{action.label}</button>}
    </div>
  </div>;
}
