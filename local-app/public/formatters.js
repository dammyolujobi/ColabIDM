export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  const decimals = idx === 0 ? 0 : idx >= 3 ? 2 : 1;
  return `${val.toFixed(decimals)} ${units[idx]}`;
}

export function formatSpeed(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `${formatBytes(n)}/s`;
}

export function formatEta(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) {
    return '—';
  }
  const s = Math.max(0, Math.round(Number(seconds)));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function formatSavings(originalBytes, outputBytes) {
  const orig = Number(originalBytes);
  const out = Number(outputBytes);
  if (!Number.isFinite(orig) || !Number.isFinite(out) || orig <= 0 || out <= 0 || out >= orig) {
    return '';
  }
  const pct = Math.round(((orig - out) / orig) * 100);
  return `${pct}% saved`;
}
