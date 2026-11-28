// Agent-agnostic domain model. All timestamps are epoch milliseconds.
// IDs are strings. Workspace.id is the normalized absolute path (lowercased drive letter on Windows).

export type AgentKind = 'claude-code' | (string & {});
export type SessionStatus = 'working' | 'waiting_for_user' | 'idle' | 'ended' | 'unknown';
export type SessionMode = 'interactive' | 'automated';
export interface Session { id: string; agentKind: AgentKind; agentVersion: string | null; mode: SessionMode;
  cwd: string | null; workspaceId: string | null; name: string | null; entrypoint: string | null; pid: number | null;
  status: SessionStatus; statusSource: 'hook' | 'inferred'; waitingReason: string | null;
  startedAt: number | null; lastActivityAt: number | null; endedAt: number | null; model: string | null; }
export type JobKind = 'background_command' | 'subagent';
export type JobStatus = 'running' | 'succeeded' | 'failed' | 'unknown';
export interface Job { id: string; sessionId: string; kind: JobKind; description: string | null; status: JobStatus;
  exitCode: number | null; startedAt: number | null; endedAt: number | null; outputRef: string | null; }
export interface Workspace { id: string; path: string; repoRoot: string | null; remoteUrl: string | null; isWorktree: boolean;
  branch: string | null; dirty: boolean | null; ahead: number | null; behind: number | null; lastCheckedAt: number | null; }
export interface Usage { messageId: string; sessionId: string; jobId: string | null; model: string | null; timestamp: number;
  inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number; thinkingTokens: number; }
export type TimelineEventType = 'user_message' | 'assistant_message' | 'tool_call' | 'tool_result'
  | 'job_started' | 'job_ended' | 'status_changed';
export interface TimelineEvent { id: string; sessionId: string; jobId: string | null; timestamp: number; type: TimelineEventType;
  toolName: string | null; durationMs: number | null; snippet: string | null; detailRef: string | null; }
