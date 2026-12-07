import Input from './ui/Input';
import Button from './ui/Button';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useLanguage } from './i18n';
import Icon from './ui/Icon';
import { composingKey, shortcutIntent } from './shortcuts';
import { conversationMatchOffsets } from './ConversationFind';

// Text inside these never counts as file content: the find bar itself, controls, toolbars and screen-reader copies.
const SKIP = '.file-find, button, input, textarea, select, [hidden], .sr-only, .content-reader-actions, .html-preview-toolbar, .workspace-reference-toolbar, .content-image-toolbar, .asset-pdf-toolbar, .change-reader-actions, .code-toolbar';
// Matches never span two of these, so a table cell or list item is searched on its own.
const BLOCK = 'p, li, td, th, pre, h1, h2, h3, h4, h5, h6, blockquote, dt, dd, caption, summary, figcaption, .diff-line, tr';

export function fileTextRanges(root: HTMLElement, query: string): Range[] {
  if (!query) return [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: node =>
    node.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
  const ranges: Range[] = [];
  let nodes: { node: Node; start: number; end: number }[] = [], text = '', block: Element | null = null;
  const flush = () => {
    for (const match of conversationMatchOffsets(text, query)) {
      const start = nodes.find(item => item.end > match.start), end = nodes.find(item => item.end >= match.end);
      if (start && end) { const range = document.createRange(); range.setStart(start.node, match.start - start.start); range.setEnd(end.node, match.end - end.start); ranges.push(range); }
    }
    nodes = []; text = '';
  };
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const owner = node.parentElement?.closest(BLOCK) ?? null;
    if (owner !== block) { flush(); block = owner; }
    const start = text.length; text += node.textContent ?? ''; nodes.push({ node, start, end: text.length });
  }
  flush();
  return ranges;
}

function scrollRangeIntoView(range: Range, root: HTMLElement) {
  const rect = range.getBoundingClientRect();
  for (let element = range.startContainer.parentElement; element; element = element.parentElement) {
    const style = getComputedStyle(element), box = element.getBoundingClientRect();
    if (/(auto|scroll)/.test(style.overflowX) && element.scrollWidth > element.clientWidth && (rect.left < box.left || rect.right > box.right))
      element.scrollBy({ left: rect.left - box.left - box.width / 2 });
    if (/(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight && (rect.top < box.top + 48 || rect.bottom > box.bottom))
      element.scrollBy({ top: rect.top - box.top - box.height / 2 });
    if (element === root) break;
  }
}

type Highlights = { set(name: string, value: unknown): void; delete(name: string): void };
const highlightApi = () => ({
  highlights: (CSS as unknown as { highlights?: Highlights }).highlights,
  HighlightType: (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight,
});

/** Find within a file viewer. Cmd/Ctrl+F opens it while focus is inside `root`, ahead of the conversation find. */
export default function FileFind({ root }: { root: RefObject<HTMLElement | null> }) {
  const { text: say } = useLanguage();
  const [open, setOpen] = useState(false), [query, setQuery] = useState(''), [index, setIndex] = useState(0), [count, setCount] = useState(0), [version, setVersion] = useState(0);
  const input = useRef<HTMLInputElement>(null), bar = useRef<HTMLDivElement>(null), matches = useRef<Range[]>([]), composing = useRef(false);
  useEffect(() => {
    const element = root.current; if (!element) return;
    const key = (event: KeyboardEvent) => {
      if (shortcutIntent(event) !== 'find') return;
      event.preventDefault(); event.stopPropagation();
      setOpen(true); requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
    };
    element.addEventListener('keydown', key);
    return () => element.removeEventListener('keydown', key);
  }, [root]);
  useEffect(() => {
    const element = root.current; if (!open || !element) return;
    let frame = 0;
    const observer = new MutationObserver(records => {
      if (records.every(record => bar.current?.contains(record.target))) return;
      cancelAnimationFrame(frame); frame = requestAnimationFrame(() => setVersion(value => value + 1));
    });
    observer.observe(element, { subtree: true, childList: true, characterData: true });
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [open, root]);
  useEffect(() => {
    matches.current = open && root.current ? fileTextRanges(root.current, query) : [];
    setCount(matches.current.length); setIndex(current => current < matches.current.length ? current : 0);
    const { highlights, HighlightType } = highlightApi();
    if (highlights && HighlightType && matches.current.length) highlights.set('file-matches', new HighlightType(...matches.current));
    else highlights?.delete('file-matches');
    return () => { highlights?.delete('file-matches'); highlights?.delete('file-current'); };
  }, [open, query, version, root]);
  useEffect(() => { setIndex(0); }, [query]);
  useEffect(() => {
    const range = matches.current[index], { highlights, HighlightType } = highlightApi();
    if (!open || !range) { highlights?.delete('file-current'); return; }
    if (highlights && HighlightType) highlights.set('file-current', new HighlightType(range));
    if (root.current) scrollRangeIntoView(range, root.current);
  }, [open, index, count, query, root]);
  const move = (delta: number) => { if (count) setIndex(current => (current + delta + count) % count); };
  const close = () => { setOpen(false); root.current?.focus({ preventScroll: true }); };
  if (!open) return null;
  const label = say('文件内查找', 'Find in file');
  return <div ref={bar} className="file-find conversation-find" role="search" aria-label={label}
    onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) composing.current = false; }}
    onKeyDown={event => { if (event.key === 'Escape' && !composing.current && !composingKey(event.nativeEvent)) { event.stopPropagation(); event.preventDefault(); close(); } }}>
    <Icon name="search" size={16} />
    <Input ref={input} type="search" aria-label={label} placeholder={label} value={query} onChange={event => setQuery(event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter' && !composing.current && !composingKey(event.nativeEvent)) { event.preventDefault(); move(event.shiftKey ? -1 : 1); } }} />
    <output data-testid="file-find-count" aria-live="polite">{count ? index + 1 : 0} / {count}</output>
    <Button type="button" disabled={!count} aria-label={say('上一个匹配', 'Previous match')} onClick={() => move(-1)}><Icon name="arrowUp" size={16} /></Button>
    <Button type="button" disabled={!count} aria-label={say('下一个匹配', 'Next match')} onClick={() => move(1)}><Icon name="arrowDown" size={16} /></Button>
    <Button type="button" aria-label={say('关闭查找', 'Close find')} onClick={close}><Icon name="close" size={16} /></Button>
  </div>;
}
