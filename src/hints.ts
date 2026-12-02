import { useEffect, useState } from 'react';
import { devicePreferences } from './devicePreferences';

/**
 * One-time, in-place hints. Each concept (the collaboration panel, review) gets one short line
 * the first time the user meets it; once dismissed it never returns until hints are reset in Settings.
 */
export type HintId = 'collab-panel' | 'first-review';
const key = 'mandala-hints', event = 'mandala-hints-changed';

function seen(): Set<string> {
  try {
    const value = JSON.parse(devicePreferences.getItem(key) ?? '[]');
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  } catch { return new Set(); }
}
function save(ids: Set<string>) {
  try { devicePreferences.setItem(key, JSON.stringify([...ids])); } catch { /* A hint that reappears is harmless. */ }
  dispatchEvent(new Event(event));
}

export const dismissHint = (id: HintId) => { const ids = seen(); if (ids.has(id)) return; ids.add(id); save(ids); };
export const resetHints = () => save(new Set());

/** Whether this hint should still be shown, and a way to retire it. */
export function useHint(id: HintId): [boolean, () => void] {
  const [visible, setVisible] = useState(() => !seen().has(id));
  useEffect(() => {
    const sync = () => setVisible(!seen().has(id));
    addEventListener(event, sync);
    return () => removeEventListener(event, sync);
  }, [id]);
  return [visible, () => dismissHint(id)];
}
