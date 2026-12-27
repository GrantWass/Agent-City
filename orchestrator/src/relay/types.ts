export type Provider = 'codex' | 'claude' | 'opencode';
export interface AgentEvent {
  id: number;
  type: 'text' | 'user' | 'tool' | 'status' | 'error' | 'approval';
  text?: string;
  status?: string;
  approvalId?: string;
  createdAt: string;
}
export interface AdapterContext {
  cwd: string;
  model?: string;
  agent?: string;
  sessionId?: string;
  emit(event: Omit<AgentEvent, 'id' | 'createdAt'>): void;
  onSession(id: string): void;
}
export interface Adapter {
  send(text: string): Promise<void>;
  /** Hand a message to the turn already running. False means it was not taken and should wait for the next turn. */
  steer?(text: string): Promise<boolean>;
  stop(): Promise<void>;
  approve(id: string, decision: 'allow' | 'deny'): Promise<void>;
  close(): Promise<void>;
}
/** `id` is a family; `resolved` is the exact model a new chat gets now, `current` its display name. */
export interface ModelOption { id: string; label: string; effort?: string; resolved?: string; current?: string }
export interface Note { id: string; text: string; createdAt: string; updatedAt: string }
export interface Project { id: string; name: string; path: string }
export interface Session {
  id: string;
  title: string;
  projectId: string;
  provider: Provider;
  model?: string;
  agent?: string;
  status: string;
  createdAt: string;
}
