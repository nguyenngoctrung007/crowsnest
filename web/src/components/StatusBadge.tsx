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

// Session or job status. Always text, never colour alone. `inferred` adds a "~" marker.
export function StatusBadge({ status, inferred = false }: { status: string; inferred?: boolean }) {
  const cls = `badge s-${Object.hasOwn(LABELS, status) ? status : 'unknown'}`;
  return (
    <span class={cls}>
      {LABELS[status] ?? status}
      {inferred && <span class="inferred" role="img" title="ước đoán" aria-label="ước đoán">~</span>}
    </span>
  );
}
