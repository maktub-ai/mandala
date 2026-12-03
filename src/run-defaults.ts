import type { AgentEffort, ReasoningEffort } from '../shared/chat-input';
import type { Cli, Config } from '../shared/types';
import { api } from './api';

type Saved = { config: Config; revision: string };

/**
 * Saves an Agent's default model and effort for one runtime. Mandala's own settings go through
 * its dedicated endpoint; other Agents through the configuration document. An empty model keeps
 * the runtime's native default; an absent effort clears the Agent's default effort.
 */
export async function saveRunDefault(agentId: string, cli: Cli, model: string, effort?: ReasoningEffort, effortModel?: string): Promise<Saved> {
  const current = await api<Saved>('/config');
  const agent = current.config.agents.find(item => item.id === agentId);
  if (!agent) throw new Error('Agent not found');
  const models = { ...agent.models, [cli]: model || undefined };
  const target = model || effortModel;
  const defaultEffort: AgentEffort | undefined = effort && target ? { cli, model: target, effort } : undefined;
  if (current.config.mandala?.agentId === agentId) {
    const mandala = current.config.mandala;
    return api<Saved>('/mandala', 'PUT', { revision: current.revision, settings: { name: agent.name, soul: mandala.soul, cli: agent.defaultCli, models, defaultEffort: defaultEffort ?? null, maxParallel: mandala.maxParallel } });
  }
  const agents = current.config.agents.map(item => {
    if (item.id !== agentId) return item;
    const { defaultEffort: _previous, ...rest } = item;
    return { ...rest, models, ...(defaultEffort ? { defaultEffort } : {}) };
  });
  await api('/config', 'PUT', { revision: current.revision, config: { ...current.config, agents } });
  return api<Saved>('/config');
}
