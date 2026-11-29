const LABELS: Record<string, string> = {
  waiting_for_user: 'Đang chờ bạn',
  working: 'Đang làm',
  idle: 'Rảnh',
  ended: 'Đã dừng',
  unknown: 'Không rõ',
  running: 'Đang chạy',
  succeeded: 'Xong',
  failed: 'Lỗi',
};

const TONE: Record<string, string> = {
  waiting_for_user: 'waiting', working: 'working', running: 'working', idle: 'idle', unknown: 'idle',
  ended: 'ended', succeeded: 'succeeded', failed: 'failed',
};

// Session or job status. Always text, never colour alone. `inferred` adds a "~" marker.
export function StatusBadge({ status, inferred = false }: { status: string; inferred?: boolean }) {
  const cls = `pill status-${Object.hasOwn(TONE, status) ? TONE[status] : 'idle'}`;
  return (
    <span class={cls}>
      {LABELS[status] ?? status}
      {inferred && <span class="inferred" role="img" title="ước đoán" aria-label="ước đoán">~</span>}
    </span>
  );
}
