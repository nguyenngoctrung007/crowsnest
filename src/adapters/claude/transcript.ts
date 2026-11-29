import type { CollectorRecord } from '../../core/ports.ts';
import type { Job, Session, TimelineEvent, Usage } from '../../core/model.ts';
import { snippet } from '../../core/redact.ts';

export interface ParseContext {
  sessionId: string;
  jobId: string | null;
  sourceRef: string; // file path, collector-private
  // Caller-owned state (one per session/file) used to pair tool_use -> tool_result across lines.
  // Callers own both maps and must prune them (e.g. drop entries older than 24 h) so they cannot grow unbounded.
  toolStarts?: Map<string, number>; // tool_use_id -> tool_use timestamp (ms)
  backgroundCommands?: Map<string, string>; // tool_use_id -> command description, for run_in_background Bash
  // tool_use_id -> subagent job started by that Agent/Task call, so an is_error tool_result can fail it. Same pruning duty.
  subagentJobs?: Map<string, { description: string | null; startedAt: number | null }>;
}
/**
 * Per-line result. sessionPatch.startedAt/lastActivityAt are this line's timestamp: consumers must apply
 * min-wins for startedAt and max-wins for lastActivityAt. A line with only thinking blocks yields usage but no
 * event (intended: nothing displayable).
 */
export interface ParsedLine {
  records: CollectorRecord[];
  sessionPatch: Partial<Pick<Session, 'cwd' | 'model' | 'entrypoint' | 'agentVersion' | 'lastActivityAt' | 'startedAt'>>;
  pendingToolUseIds: { add: string[]; remove: string[] };
  // Every tool_result with is_error:true (tool_use id + line timestamp), independent of any in-memory pairing state,
  // so a consumer can fail a job whose tool_use was parsed by an earlier process. Unknown ids are ordinary tool errors.
  toolErrors: { id: string; ts: number | null }[];
}

const MAX_INPUT_JSON = 64 * 1024;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// "Command running in background with ID: <id>. Output is being written to: <path>.output. ..."
const BG_ID = /Command running in background with ID: ([A-Za-z0-9_-]+)/;
const BG_OUT = /Output is being written to: (.+?\.output)/;

function textOf(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const b of content) if (isObj(b) && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  return parts.length ? parts.join('\n') : null;
}

// Never throws; null = ignored/unknown line. Missing timestamp -> 0 on records (types require a number)
// and the timestamp-derived sessionPatch fields are omitted. startedAt in the patch is this line's
// timestamp; the caller should keep the minimum.
export function parseTranscriptLine(line: string, lineOffset: number, ctx: ParseContext): ParsedLine | null {
  try {
    return parse(line, lineOffset, ctx);
  } catch {
    return null;
  }
}

function parse(line: string, lineOffset: number, ctx: ParseContext): ParsedLine | null {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!isObj(raw)) return null;
  const type = raw.type;
  if (type !== 'assistant' && type !== 'user') return null;
  const message = raw.message;
  if (!isObj(message)) return null;
  const c = message.content;
  if (type === 'assistant' ? !Array.isArray(c) : typeof c !== 'string' && !Array.isArray(c)) return null;

  const parsedTs = typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) : NaN;
  const ts = Number.isNaN(parsedTs) ? null : parsedTs;
  const now = ts ?? 0;

  const out: ParsedLine = { records: [], sessionPatch: {}, pendingToolUseIds: { add: [], remove: [] }, toolErrors: [] };
  const patch = out.sessionPatch;
  const cwd = str(raw.cwd); if (cwd) patch.cwd = cwd;
  const version = str(raw.version); if (version) patch.agentVersion = version;
  const entrypoint = str(raw.entrypoint); if (entrypoint) patch.entrypoint = entrypoint;
  if (ts !== null) { patch.lastActivityAt = ts; patch.startedAt = ts; }

  const detailRef = `${ctx.sourceRef}#${lineOffset}`;
  const event = (blockIndex: number, t: TimelineEvent['type'], toolName: string | null,
    durationMs: number | null, text: string | null): void => {
    out.records.push({ kind: 'event', value: {
      id: `${ctx.sessionId}:${lineOffset}:${blockIndex}`, sessionId: ctx.sessionId, jobId: ctx.jobId,
      timestamp: now, type: t, toolName, durationMs, snippet: snippet(text), detailRef,
    } });
  };
  const content = message.content;
  const blocks: unknown[] = Array.isArray(content) ? content : [];

  if (type === 'assistant') {
    const model = str(message.model);
    if (model) patch.model = model;
    const messageId = str(message.id);
    const usage = message.usage;
    if (messageId && isObj(usage)) {
      const details = usage.output_tokens_details;
      out.records.push({ kind: 'usage', value: {
        messageId, sessionId: ctx.sessionId, jobId: ctx.jobId, model, timestamp: now,
        inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens),
        cacheCreationTokens: num(usage.cache_creation_input_tokens), cacheReadTokens: num(usage.cache_read_input_tokens),
        thinkingTokens: isObj(details) ? num(details.thinking_tokens) : 0,
      } satisfies Usage });
    }
    let sawText = false;
    blocks.forEach((b, i) => {
      if (!isObj(b)) return;
      if (b.type === 'text' && !sawText && typeof b.text === 'string') {
        sawText = true;
        event(i, 'assistant_message', null, null, b.text);
      } else if (b.type === 'tool_use') {
        const id = str(b.id);
        const name = (str(b.name) ?? 'unknown').slice(0, 200);
        const input = isObj(b.input) ? b.input : {};
        event(i, 'tool_call', name, null, JSON.stringify(input).slice(0, MAX_INPUT_JSON));
        if (!id) return;
        out.pendingToolUseIds.add.push(id);
        if (ts !== null) ctx.toolStarts?.set(id, ts);
        if (name === 'Bash' && input.run_in_background === true) {
          ctx.backgroundCommands?.set(id, snippet(str(input.command)) ?? '');
        } else if (name === 'Agent' || name === 'Task') {
          const description = snippet(str(input.description) ?? str(input.prompt));
          ctx.subagentJobs?.set(id, { description, startedAt: ts });
          out.records.push({ kind: 'job', value: {
            id, sessionId: ctx.sessionId, kind: 'subagent',
            description,
            status: 'running', exitCode: null, startedAt: ts, endedAt: null, outputRef: null,
          } satisfies Job });
        }
      }
    });
  } else if (typeof content === 'string') {
    event(0, 'user_message', null, null, content);
  } else {
    let sawText = false;
    blocks.forEach((b, i) => {
      if (!isObj(b)) return;
      if (b.type === 'text' && !sawText && typeof b.text === 'string') {
        sawText = true;
        event(i, 'user_message', null, null, b.text);
      } else if (b.type === 'tool_result') {
        const id = str(b.tool_use_id);
        const text = textOf(b.content);
        let durationMs: number | null = null;
        if (id) {
          out.pendingToolUseIds.remove.push(id);
          if (b.is_error === true) out.toolErrors.push({ id, ts });
          const start = ctx.toolStarts?.get(id);
          if (start !== undefined && ts !== null) durationMs = Math.max(0, ts - start);
          const sub = ctx.subagentJobs?.get(id);
          if (sub !== undefined) {
            // A refused/failed Agent launch never produces a subagent transcript: nothing else would complete the job.
            if (b.is_error === true) {
              out.records.push({ kind: 'job', value: {
                id, sessionId: ctx.sessionId, kind: 'subagent', description: sub.description,
                status: 'failed', exitCode: null, startedAt: sub.startedAt, endedAt: ts, outputRef: null,
              } satisfies Job });
            }
            ctx.subagentJobs?.delete(id);
          }
          const bgCommand = ctx.backgroundCommands?.get(id);
          if (bgCommand !== undefined) {
            const tur = raw.toolUseResult;
            const taskId = text?.match(BG_ID)?.[1] ?? (isObj(tur) ? str(tur.backgroundTaskId) : null);
            if (taskId) {
              out.records.push({ kind: 'job', value: {
                id: taskId, sessionId: ctx.sessionId, kind: 'background_command', description: bgCommand || null,
                status: 'running', exitCode: null, startedAt: start ?? null, endedAt: null,
                outputRef: text?.match(BG_OUT)?.[1] ?? null,
              } satisfies Job });
            }
            ctx.backgroundCommands?.delete(id);
          }
          ctx.toolStarts?.delete(id);
        }
        event(i, 'tool_result', null, durationMs, text);
      }
    });
  }
  return out;
}
