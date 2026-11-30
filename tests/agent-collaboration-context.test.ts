import { expect, it } from 'vitest';
import { agentRequestLead, agentRequestText, collaborationInstructions, conversationContext, hostContextInstructions, sessionContextInstructions } from '../server/conversation-context';
import { mandalaInstructionParts } from '../server/mandala';
import type { Config, Conversation } from '../shared/types';

const config = {
  projects: [], automations: [],
  mandala: { agentId: 'main', soul: '' },
  agents: [
    { id: 'main', name: 'Mandala', systemRole: 'mandala', instructions: '', defaultCli: 'codex', models: {}, mcp: [], skills: [] },
    { id: 'writer', name: 'Docs writer', instructions: '', defaultCli: 'codex', models: {}, mcp: [], skills: [] },
    { id: 'reviewer', name: 'Reviewer', instructions: '', defaultCli: 'codex', models: {}, mcp: [], skills: [] },
  ],
} as unknown as Config;

it('relays a request as plain text with a lead line and no routing identifiers', () => {
  const text = agentRequestText(config, 'main', 'Summarize the release notes.');
  expect(text.startsWith(agentRequestLead + " From Mandala, on the user's behalf.")).toBe(true);
  expect(text.endsWith('\n\nSummarize the release notes.')).toBe(true);
  expect(text).not.toMatch(/messageId|fromAgentId|Agent inquiry \(data\)|\{/);
  expect(agentRequestText(config, 'reviewer', 'Check this.')).toContain('From "Reviewer", a teammate Agent');
});

it('explains relayed requests once in the stable brief of ordinary Agents only', () => {
  const brief = collaborationInstructions(config, 'writer');
  expect(brief).toContain(agentRequestLead);
  expect(brief).toContain('delivered back to the sender automatically');
  expect(collaborationInstructions(config, 'main')).toBe('');
  expect(collaborationInstructions(config, undefined)).toBe('');
});

it('keeps per-conversation scope out of the stable brief opening', () => {
  const context = conversationContext(config, { projectId: '', agentId: 'writer' }, '/tmp/writer');
  const opening = hostContextInstructions(context, 'chat-1', 'codex');
  expect(opening.startsWith('# Mandala Agent Runtime')).toBe(true);
  expect(opening).toContain('You are "Docs writer"');
  expect(opening).not.toContain('chat-1');
  expect(hostContextInstructions(context, 'chat-2', 'claude')).toBe(opening);
  expect(sessionContextInstructions(context, 'chat-1', 'codex')).toContain('"conversationId":"chat-1"');
});

it('asks the coordinator to delegate by default and keeps the directory snapshot out of the stable part', () => {
  const { stable, volatile } = mandalaInstructionParts(config, { agentId: 'main', purpose: 'mandala-main' } as Conversation);
  expect(stable).toMatch(/Delegate by default/);
  expect(stable).toMatch(/even when you could do it yourself/);
  expect(stable).not.toContain('MANDALA_DIRECTORY_SUMMARY_JSON');
  expect(volatile).toContain('MANDALA_DIRECTORY_SUMMARY_JSON');
});

it('wraps per-turn recall as reference data appended after the request', async () => {
  const { turnContextBlock } = await import('../server/conversation-context');
  expect(turnContextBlock(['', '  '])).toBe('');
  const block = turnContextBlock(['<memory_context>\nfact\n</memory_context>', 'doc note']);
  expect(block.startsWith('\n\n<mandala-turn-context>\n')).toBe(true);
  expect(block).toContain('not part of the user\'s message');
  expect(block).toContain('fact');
  expect(block).toContain('doc note');
  expect(block.endsWith('</mandala-turn-context>')).toBe(true);
});
