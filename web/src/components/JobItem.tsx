import type { JobView } from '../api.ts';
import { formatDuration, relativeAgo } from '../format.ts';
import { sessionHref } from '../hooks.ts';
import { JobOutput } from './JobOutput.tsx';
import { Meta } from './Meta.tsx';
import { ModelBadge } from './ModelBadge.tsx';
import { StatusBadge } from './StatusBadge.tsx';

export const JOB_KIND: Record<string, string> = { background_command: 'Lệnh nền', subagent: 'Subagent' };

// One job or subagent: "description · model · status". `sessionLabel` adds a link to its session (overview).
export function JobItem({ job, now, sessionLabel, withOutput = false }: {
  job: JobView; now: number; sessionLabel?: string; withOutput?: boolean;
}) {
  const started = job.startedAt;
  const duration = started !== null && job.endedAt !== null ? formatDuration(job.endedAt - started) : null;
  return (
    <li class="row job">
      <div class="row-main">
        <StatusBadge status={job.status} />
        <strong class="row-title">{job.description ?? JOB_KIND[job.kind] ?? job.kind}</strong>
        <Meta items={[
          JOB_KIND[job.kind] ?? job.kind,
          job.model && <ModelBadge model={job.model} />,
          job.exitCode !== null && job.exitCode !== 0 && `mã thoát ${job.exitCode}`,
          duration,
          started !== null && relativeAgo(started, now),
          sessionLabel !== undefined && <a href={sessionHref(job.sessionId)}>{sessionLabel}</a>,
        ]} />
      </div>
      {withOutput && job.hasOutput && <JobOutput jobId={job.id} />}
    </li>
  );
}
