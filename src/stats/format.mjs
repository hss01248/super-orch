export const STATS_APPENDIX_MARKER = '<!-- super-orch-stats-appendix -->';

export const EMPTY_USAGE_KEYS = [
  'input_tokens',
  'output_tokens',
  'thinking_tokens',
  'cache_read_tokens',
  'total_tokens',
];

export function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function normalizeCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function addCount(target, key, value) {
  const normalized = normalizeCount(value);
  if (normalized === null) return;
  target[key] = (target[key] ?? 0) + normalized;
}

export function formatCount(value) {
  const normalized = normalizeCount(value);
  return normalized === null ? '-' : String(normalized);
}

export function formatExactCount(value) {
  const normalized = normalizeCount(value);
  return normalized === null ? '-' : formatExactNumber(normalized);
}

export function zeroUsage() {
  return {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  };
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return zeroUsage();
  let input = toNumber(raw.input_tokens ?? raw.input);
  const output = toNumber(raw.output_tokens ?? raw.output);
  const thinking = toNumber(raw.thinking_tokens ?? raw.thinking ?? raw.reasoning);
  const cacheRead = toNumber(
    raw.cache_read_tokens ?? raw.cache_read ?? raw.cacheRead ?? raw.cache?.read,
  );
  const explicitTotal = toNumber(raw.total ?? raw.total_tokens);

  // Legacy/minimal fixtures sometimes only carry total_tokens; attribute it to fresh input
  // so the aggregate still reflects real consumption.
  if (input === 0 && output === 0 && thinking === 0 && cacheRead === 0 && explicitTotal > 0) {
    input = explicitTotal;
  }
  const computedTotal = input + output + thinking;
  const total = explicitTotal > 0 ? explicitTotal : computedTotal;
  return {
    input_tokens: input,
    output_tokens: output,
    thinking_tokens: thinking,
    cache_read_tokens: cacheRead,
    total_tokens: total,
  };
}

export function addUsage(target, raw) {
  const u = normalizeUsage(raw);
  for (const key of EMPTY_USAGE_KEYS) {
    target[key] = (target[key] || 0) + (u[key] || 0);
  }
  return target;
}

export function shortModelName(model) {
  const raw = String(model || '').trim();
  if (!raw) return 'unknown';
  if (raw === 'local-verify') return '(本地校验)';
  const slash = raw.lastIndexOf('/');
  return slash >= 0 && slash < raw.length - 1 ? raw.slice(slash + 1) : raw;
}

export function formatDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '0s';
  const total = Math.round(n);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes}m${String(seconds).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h${String(remMinutes).padStart(2, '0')}m`;
}

export function formatTokens(n) {
  const value = Number(n) || 0;
  if (value <= 0) return '0';
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
  return `${Math.round(value)}`;
}

export function formatExactNumber(n) {
  const value = Math.round(Number(n) || 0);
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return String(str ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}

export function charDisplayWidth(cp) {
  if (cp === 0) return 0;
  // Control characters
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Combining marks, variation selectors, ZWJ
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d
  ) {
    return 0;
  }
  // East Asian Wide / Fullwidth
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(str) {
  let width = 0;
  for (const ch of stripAnsi(str)) {
    width += charDisplayWidth(ch.codePointAt(0));
  }
  return width;
}

export function padDisplay(str, width, align = 'left') {
  const s = String(str ?? '');
  const w = displayWidth(s);
  if (w >= width) return s;
  const pad = ' '.repeat(width - w);
  if (align === 'right') return `${pad}${s}`;
  if (align === 'center') {
    const left = Math.floor((width - w) / 2);
    return `${' '.repeat(left)}${s}${' '.repeat(width - w - left)}`;
  }
  return `${s}${pad}`;
}

export function truncateDisplay(str, maxWidth) {
  const s = String(str ?? '');
  if (displayWidth(s) <= maxWidth) return s;
  if (maxWidth <= 1) return '…';
  let out = '';
  let width = 0;
  for (const ch of s) {
    const w = charDisplayWidth(ch.codePointAt(0));
    if (width + w > maxWidth - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

export function renderBoxTable({ title = '', headers = [], rows = [], aligns = [] } = {}) {
  const normalizedRows = rows.map((row) =>
    Array.isArray(row)
      ? { cells: row, total: false }
      : { cells: row.cells || [], total: Boolean(row.total) },
  );
  const colCount = headers.length || Math.max(0, ...normalizedRows.map((r) => r.cells.length), 0);
  if (colCount === 0) return '';

  const widths = new Array(colCount).fill(0);
  for (let i = 0; i < colCount; i += 1) {
    widths[i] = displayWidth(headers[i] ?? '');
  }
  for (const row of normalizedRows) {
    for (let i = 0; i < colCount; i += 1) {
      widths[i] = Math.max(widths[i], displayWidth(row.cells[i] ?? ''));
    }
  }

  const innerWidth = widths.reduce((sum, w) => sum + w, 0) + 2 * colCount + (colCount - 1);
  const formatRow = (cells) =>
    `│ ${cells
      .map((cell, idx) => padDisplay(cell ?? '', widths[idx] ?? 0, aligns[idx] || 'left'))
      .join(' │ ')} │`;

  const lines = [];
  if (title) {
    const titleText = `─ ${title} `;
    const fillLen = Math.max(0, innerWidth - displayWidth(titleText));
    lines.push(`┌${titleText}${'─'.repeat(fillLen)}┐`);
  } else {
    lines.push(`┌${'─'.repeat(innerWidth)}┐`);
  }
  if (headers.length > 0) {
    lines.push(formatRow(headers));
    lines.push(`├${'─'.repeat(innerWidth)}┤`);
  }
  normalizedRows.forEach((row, idx) => {
    if (row.total && idx > 0) {
      lines.push(`├${'─'.repeat(innerWidth)}┤`);
    }
    lines.push(formatRow(row.cells));
  });
  lines.push(`└${'─'.repeat(innerWidth)}┘`);
  return lines.join('\n');
}

export function renderShareBar(share, width = 10) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(share) ? share : 0));
  let filled = Math.round(clamped * width);
  if (clamped > 0 && filled === 0) filled = 1;
  if (clamped < 1 && filled === width) filled = width - 1;
  const pct = Math.round(clamped * 100);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)} ${String(pct).padStart(3, ' ')}%`;
}


export function escapeMdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function mdRow(cells) {
  return `| ${cells.map(escapeMdCell).join(' | ')} |`;
}

