import { createHash } from 'node:crypto';
import type { TurnOptions } from '../shared/chat-input';
import type { RunIdentity } from '../shared/tasks';
import type { ApprovalMode, CliStatus, McpServer, ModelChoice } from '../shared/types';
import type { RpcMessage } from './rpc';
import { bindLocalCatalogLauncher } from './runtime';

export type NativeForkInput = string | { sha256: string };

export function matchesNativeForkInput(text: unknown, expected: NativeForkInput): boolean {
  if (typeof text !== 'string') return false;
  return typeof expected === 'string' ? text === expected : createHash('sha256').update(text).digest('hex') === expected.sha256;
}

export type RuntimeOptions = {
  signal?: AbortSignal;
  cwd: string;
  extraArgs?: string[];
  fullAccess?: boolean;
  safeSystem?: boolean;
  model?: string;
  gateway?: 'native' | 'unavailable';
  /** Internal opt-in set only by the local catalog session manager. */
  [bindLocalCatalogLauncher]?: true;
  env?: Record<string, string>;
  onEvent: (event: RpcMessage) => void;
  onApproval: (request: RpcMessage) => void;
  onExit: (reason: string) => void;
};
// A local-only capability. It cannot be passed through the SSH RPC transport.
export const readOnlyContextResume = Symbol('readOnlyContextResume');

export interface ExecutionClient {
  inspectContext?(nativeId:string,mode?:typeof readOnlyContextResume):Promise<{settled:boolean;completedCompactions?:string[]}>;
  compactThread?(nativeId:string):Promise<'started'|'completed'|'noop'|'unsupported'>;
  getStatus(explain?:boolean): Promise<CliStatus & {nativeAccountPresent?:boolean;nativeVersion?:string;capabilityIssue?:NonNullable<CliStatus['diagnostics']>['capabilityIssue']}>;
  requiresRuntimeReload?(runtimeMailboxPath?:string):Promise<boolean>;
  assertReloadable?(nativeId:string,nativeTurnId?:string):Promise<void>;
  releaseTurnBackground?(nativeId:string,nativeTurnId:string):Promise<void>;
  inspectInvocation?(identity: RunIdentity): Promise<"running" | "succeeded" | "failed" | "unknown">;
  getContextWindow?(model?: string): Promise<number | undefined>;
  /** A model hint allows adapters with active-model-only capabilities to inspect that model. */
  listModels(model?: string): Promise<ModelChoice[]>;
  startThread(options: {
    cwd: string;
    instructions: string;
    model?: string;
    mcp?: McpServer[];
    ephemeral?: boolean;
    safeSystem?: boolean;
    runtimeWorkspaceRoots?: string[];
    runtimeMailboxPath?: string;
  }): Promise<string>;
  resumeThread(nativeId: string, mcp?: McpServer[], instructions?: string, model?: string, runtimeWorkspaceRoots?: string[], runtimeMailboxPath?: string): Promise<void>;
  nameEmptyThread?(nativeId: string, name: string): Promise<void>;
  readEmptyNamedThread?(nativeId: string, name: string): Promise<boolean>;
  forkThread?(nativeId: string, userInputs: NativeForkInput[], beforeIndex: number, model?: string): Promise<string>;
  setSkillRoots?(roots: string[]): Promise<void>;
  listMcpStatus?(nativeId: string): Promise<Record<string, string | null>>;
  listSkills?(cwd: string): Promise<{ name: string; path: string }[]>;
  prepareTurn?(nativeId: string, options?: TurnOptions): Promise<void>;
  startTurn(nativeId: string, text: string, approvalMode?: ApprovalMode, runtimeWorkspaceRoots?: string[], options?: TurnOptions): Promise<string>;
  steerTurn?(nativeId: string, expectedTurnId: string, text: string, clientUserMessageId: string): Promise<boolean>;
  interrupt(nativeId: string, turnId: string): Promise<void>;
  replyApproval(id: string | number, result: unknown): void;
  close(): void | Promise<void>;
}
