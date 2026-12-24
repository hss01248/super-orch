import fs from 'node:fs';
import { LIVE_VERIFY_DRIVERS } from './constants.mjs';

const LIVE_VERIFY_STATUSES = ['PASS', 'FAIL', 'ENV_BLOCKED'];
const FENCED_BLOCK_RE = /```([^\r\n]*)\r?\n([\s\S]*?)```/g;

function parseCountValue(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function parseCaseArray(value) {
  if (!Array.isArray(value)) return null;
  return value
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
}

function normalizeCaseListForCompare(list) {
  return (Array.isArray(list) ? list : [])
    .map((item) => String(item ?? '').trim().toUpperCase())
    .sort();
}

function normalizeLiveVerifyObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const warnings = [];
  const rawStatus = typeof obj.status === 'string' ? obj.status.trim().toUpperCase() : '';
  const hasSchemaKey = [
    'passed_count',
    'failed_count',
    'blocked_count',
    'passed_cases',
    'failed_cases',
    'pending_cases',
    'human_action',
    'blocked_reason',
    'summary',
    'drivers_used',
    'fallback_requested',
  ].some((key) => Object.prototype.hasOwnProperty.call(obj, key) || Object.prototype.hasOwnProperty.call(obj, camelCaseKey(key)));
  if (!rawStatus || !hasSchemaKey) return null;

  const readCount = (camel, snake) => {
    const raw = obj[snake] ?? obj[camel];
    const parsed = parseCountValue(raw);
    if (parsed === null) {
      if (raw !== undefined) warnings.push(`Invalid ${snake} (${JSON.stringify(raw)}); using 0`);
      else warnings.push(`Missing ${snake}; using 0`);
      return 0;
    }
    return parsed;
  };
  const readCases = (camel, snake) => {
    const raw = obj[snake] ?? obj[camel];
    const parsed = parseCaseArray(raw);
    if (parsed === null) {
      if (raw !== undefined) warnings.push(`Invalid ${snake} (expected array); using []`);
      else warnings.push(`Missing ${snake}; using []`);
      return [];
    }
    return parsed;
  };

  const passedCount = readCount('passedCount', 'passed_count');
  const failedCount = readCount('failedCount', 'failed_count');
  const blockedCount = readCount('blockedCount', 'blocked_count');
  const passedCases = readCases('passedCases', 'passed_cases');
  const failedCases = readCases('failedCases', 'failed_cases');
  const pendingCases = readCases('pendingCases', 'pending_cases');
  const driversRaw = obj.drivers_used ?? obj.driversUsed;
  const driversUsed = Array.isArray(driversRaw)
    ? driversRaw.map((d) => String(d ?? '').trim().toLowerCase()).filter(Boolean)
    : [];
  const fallbackRequested = obj.fallback_requested === true || obj.fallbackRequested === true;
  const blockedReasonRaw = obj.blocked_reason ?? obj.blockedReason;
  const blockedReason =
    typeof blockedReasonRaw === 'string' && blockedReasonRaw.trim() ? blockedReasonRaw.trim() : null;
  const humanActionRaw = obj.human_action ?? obj.humanAction;
  const humanAction =
    typeof humanActionRaw === 'string' && humanActionRaw.trim() ? humanActionRaw.trim() : null;
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';

  return {
    status: rawStatus,
    passedCount,
    failedCount,
    blockedCount,
    passedCases,
    failedCases,
    pendingCases,
    driversUsed,
    fallbackRequested,
    blockedReason,
    humanAction,
    summary,
    warnings,
  };
}

function camelCaseKey(snake) {
  return snake.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

function tryParseJsonObject(body) {
  const raw = String(body ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // try extracting braces below
  }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function extractLiveVerifyBlock(text) {
  const raw = String(text ?? '');
  const blocks = [];
  for (const match of raw.matchAll(FENCED_BLOCK_RE)) {
    const info = String(match[1] || '').trim();
    const body = String(match[2] || '').trim();
    const before = raw.slice(0, match.index);
    const prevLines = before
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const prevLine = prevLines.at(-1) || '';
    const marked =
      /live[_\s-]*verify[_\s-]*schema/i.test(info) || /live[_\s-]*verify[_\s-]*schema/i.test(prevLine);
    blocks.push({ marked, body });
  }
  const markedFirst = [
    ...blocks.filter((b) => b.marked).reverse(),
    ...blocks.filter((b) => !b.marked).reverse(),
  ];
  for (const block of markedFirst) {
    const obj = tryParseJsonObject(block.body);
    if (!obj) continue;
    const normalized = normalizeLiveVerifyObject(obj);
    if (normalized) return normalized;
  }
  return null;
}

function createEmptyNormalizedLiveBlock() {
  return {
    status: '',
    passedCount: 0,
    failedCount: 0,
    blockedCount: 0,
    passedCases: [],
    failedCases: [],
    pendingCases: [],
    driversUsed: [],
    fallbackRequested: false,
    blockedReason: null,
    humanAction: null,
    summary: '',
    warnings: [],
  };
}

/**
 * Fail-closed parser + cross-validator for `.super-orch/runtime/e2e-report.md` and the final reply.
 * Both must carry a valid fenced `LIVE_VERIFY_SCHEMA` JSON block with identical core fields.
 */
export function parseLiveVerifyResult(replyText, { reportPath = null } = {}) {
  const warnings = [];
  const replyBlock = extractLiveVerifyBlock(replyText);
  let reportBlock = null;
  let reportReadable = false;
  let reportContent = '';
  if (reportPath && fs.existsSync(reportPath)) {
    try {
      reportContent = fs.readFileSync(reportPath, 'utf8');
      reportReadable = true;
    } catch {
      reportReadable = false;
    }
  }
  if (reportReadable) reportBlock = extractLiveVerifyBlock(reportContent);

  if (!replyBlock) {
    warnings.push('Missing or invalid fenced LIVE_VERIFY_SCHEMA JSON block in reply text');
  } else {
    warnings.push(...replyBlock.warnings);
  }
  if (!reportPath) {
    warnings.push('Report path was not provided for LIVE_VERIFY_SCHEMA cross-check');
  } else if (!reportReadable) {
    warnings.push(`Required report file is missing or unreadable: ${reportPath}`);
  } else if (!reportBlock) {
    warnings.push('Report file is missing or invalid fenced LIVE_VERIFY_SCHEMA JSON block');
  } else {
    warnings.push(...reportBlock.warnings);
  }

  const base = replyBlock || reportBlock || createEmptyNormalizedLiveBlock();
  const buildResult = ({
    parsed = false,
    status = 'FAIL',
    fallbackBlock = base,
    fallbackRequested = false,
    extraWarnings = [],
  } = {}) => ({
    parsed: Boolean(parsed),
    status,
    driversUsed: Array.isArray(fallbackBlock.driversUsed) ? fallbackBlock.driversUsed : [],
    fallbackRequested: Boolean(fallbackRequested),
    passedCount: fallbackBlock.passedCount || 0,
    failedCount: fallbackBlock.failedCount || 0,
    blockedCount: fallbackBlock.blockedCount || 0,
    passedCases: Array.isArray(fallbackBlock.passedCases) ? [...fallbackBlock.passedCases] : [],
    pendingCases: Array.isArray(fallbackBlock.pendingCases) ? [...fallbackBlock.pendingCases] : [],
    failedCases: Array.isArray(fallbackBlock.failedCases) ? [...fallbackBlock.failedCases] : [],
    blockedReason: fallbackBlock.blockedReason || null,
    humanAction: fallbackBlock.humanAction || null,
    summary: fallbackBlock.summary || '',
    warnings: [...new Set([...warnings, ...extraWarnings])],
  });

  if (!replyBlock || !reportBlock) {
    return buildResult({ parsed: false, status: 'FAIL' });
  }

  const mismatches = [];
  if (replyBlock.status !== reportBlock.status) mismatches.push('status');
  if (replyBlock.passedCount !== reportBlock.passedCount) mismatches.push('passed_count');
  if (replyBlock.failedCount !== reportBlock.failedCount) mismatches.push('failed_count');
  if (replyBlock.blockedCount !== reportBlock.blockedCount) mismatches.push('blocked_count');
  if (
    JSON.stringify(normalizeCaseListForCompare(replyBlock.passedCases)) !==
    JSON.stringify(normalizeCaseListForCompare(reportBlock.passedCases))
  ) {
    mismatches.push('passed_cases');
  }
  if (
    JSON.stringify(normalizeCaseListForCompare(replyBlock.failedCases)) !==
    JSON.stringify(normalizeCaseListForCompare(reportBlock.failedCases))
  ) {
    mismatches.push('failed_cases');
  }
  if (
    JSON.stringify(normalizeCaseListForCompare(replyBlock.pendingCases)) !==
    JSON.stringify(normalizeCaseListForCompare(reportBlock.pendingCases))
  ) {
    mismatches.push('pending_cases');
  }
  const normalizeDrivers = (arr) =>
    [...new Set((Array.isArray(arr) ? arr : []).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean))].sort();
  if (
    JSON.stringify(normalizeDrivers(replyBlock.driversUsed)) !==
    JSON.stringify(normalizeDrivers(reportBlock.driversUsed))
  ) {
    mismatches.push('drivers_used');
  }
  if (mismatches.length > 0) {
    warnings.push(`LIVE_VERIFY_SCHEMA mismatch between reply and report on: ${mismatches.join(', ')}`);
  }

  const validStatus = LIVE_VERIFY_STATUSES.includes(replyBlock.status);
  if (!validStatus) {
    warnings.push(`Invalid LIVE_VERIFY_SCHEMA status: ${replyBlock.status || '(empty)'}`);
  }

  const passedUpper = new Set(normalizeCaseListForCompare(replyBlock.passedCases));
  const failedUpper = new Set(normalizeCaseListForCompare(replyBlock.failedCases));
  const overlap = [...passedUpper].filter((id) => failedUpper.has(id));
  const hasFailure =
    replyBlock.failedCount > 0 || replyBlock.failedCases.length > 0 || overlap.length > 0;
  if (overlap.length > 0) {
    warnings.push(`passed_cases and failed_cases overlap: ${overlap.join(', ')}`);
  }

  let status;
  if (!validStatus || mismatches.length > 0 || hasFailure) {
    status = 'FAIL';
    if (hasFailure && validStatus && mismatches.length === 0) {
      warnings.push('FAIL forced because failed_count/failed_cases/overlap indicates failures');
    }
  } else if (replyBlock.status === 'PASS') {
    if (
      replyBlock.pendingCases.length > 0 ||
      replyBlock.blockedCount > 0 ||
      replyBlock.passedCount <= 0 ||
      replyBlock.passedCases.length <= 0
    ) {
      status = 'FAIL';
      warnings.push(
        'PASS rejected fail-closed: pending_cases non-empty, blocked_count > 0, or no effective passed case',
      );
    } else {
      status = 'PASS';
    }
  } else if (replyBlock.status === 'ENV_BLOCKED') {
    status = 'ENV_BLOCKED';
  } else {
    status = 'FAIL';
  }

  const bothFallbackRequested =
    replyBlock.fallbackRequested === true && reportBlock.fallbackRequested === true;
  if (status === 'ENV_BLOCKED') {
    const replyHumanOk = Boolean(replyBlock.humanAction && replyBlock.humanAction.trim());
    const reportHumanOk = Boolean(reportBlock.humanAction && reportBlock.humanAction.trim());
    if (!bothFallbackRequested && (!replyHumanOk || !reportHumanOk)) {
      status = 'FAIL';
      warnings.push(
        'ENV_BLOCKED rejected fail-closed: non-empty human_action is required in both reply and report JSON blocks',
      );
    }
  }

  const parsed = Boolean(validStatus && mismatches.length === 0);
  return buildResult({
    parsed,
    status,
    fallbackBlock: replyBlock,
    fallbackRequested: status === 'ENV_BLOCKED' ? bothFallbackRequested : false,
  });
}
