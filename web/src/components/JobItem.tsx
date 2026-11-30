import type { JobView } from '../api.ts';
import { formatDuration, relativeAgo } from '../format.ts';
import { sessionHref } from '../hooks.ts';
import { JobOutput } from './JobOutput.tsx';
import { Meta } from './Meta.tsx';
import { ModelBadge } from './ModelBadge.tsx';
import { StatusBadge } from './StatusBadge.tsx';

export const JOB_KIND: Record<string, string> = { background_command: 'Lệnh nền', subagent: 'Subagent' };

// One job or subagent: status | description · kind ........ session · duration · time. `sessionLabel` links its session.
export function JobItem({ job, now, sessionLabel, withOutput = false }: {
  job: JobView; now: number; sessionLabel?: string; withOutput?: boolean;
}) {
  const started = job.startedAt;
  const duration = started !== null && job.endedAt !== null ? formatDuration(job.endedAt - started) : null;
  const title = job.description ?? JOB_KIND[job.kind] ?? job.kind;
  return (
    <li class={job.status === 'failed' ? 'row job job-failed' : 'row job'}>
      <div class="row-main">
        <StatusBadge status={job.status} />
        <span class="row-lead">
          <strong class={job.kind === 'background_command' ? 'row-title ellipsis cmd' : 'row-title ellipsis'} title={title}>{title}</strong>
          <span class="stamp">{JOB_KIND[job.kind] ?? job.kind}</span>
        </span>
        <span class="row-side">
          <Meta items={[
            sessionLabel !== undefined && <a class="ellipsis job-session" href={sessionHref(job.sessionId)} title={sessionLabel}>{sessionLabel}</a>,
            job.exitCode !== null && job.exitCode !== 0 && `mã thoát ${job.exitCode}`,
            duration,
            started !== null && relativeAgo(started, now),
          ]} />
          <ModelBadge model={job.model} />
        </span>
      </div>
      {withOutput && job.hasOutput && <JobOutput jobId={job.id} />}
    </li>
  );
}
