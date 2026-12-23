import { spawnSync } from 'node:child_process';

const NON_RETRYABLE_PATTERNS = [
  /\b(401|403)\b/i,
  /unauthori[sz]ed|forbidden|invalid[\s_-]*api[\s_-]*key|authentication failed|not logged in/i,
  /quota[\s_-]*exceeded|insufficient[\s_-]*(balance|credits|quota)|billing|payment[\s_-]*required/i,
  /\b(ENOENT|EACCES|EPERM)\b/i,
  /unknown (option|flag)|invalid --|invalid model|model .* not found|is not recognized as/i,
  /missing (?:\.super-orch\/runtime|\.ai)\/|not a git repository|invalid (?:\.super-orch\/runtime|\.ai)\/flow\.json/i,
  /\bSIGINT\b|aborted by user/i,
];

const TRANSIENT_NETWORK_PATTERNS = [
  /\b(429|500|502|503|504)\b/i,
  /rate[\s_-]*limit|too many requests|overloaded|temporarily unavailable|service unavailable/i,
  /bad gateway|gateway timeout/i,
  /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE)\b/i,
  /socket hang up|fetch failed|network error|connection (reset|closed|refused|timed out)/i,
  /stream.*(closed|aborted|interrupted|terminated)|unexpected end of json/i,
  // Go net/http, TLS, HTTP/2 and proxy transport failures (e.g. agy CLI)
  /:\s*(?:unexpected\s+)?EOF\b/i,
  /\btls\s+handshake\s+timeout\b/i,
  /\bi\/o\s+timeout\b/i,
  /\bcontext\s+deadline\s+exceeded\b/i,
  /\bproxyconnect\s+tcp\b/i,
  /http2:\s*(?:client|server)\s+connection\s+lost/i,
  /\bwsarecv\b.*forcibly\s+closed/i,
  /\bwebsocket\s+closed\s+with\s+code\s+1006\b/i,
];

export function createTypedError(message, { kind = null, retryable = undefined, sessionId = null } = {}) {
  const err = new Error(message);
  if (kind) err.errorKind = kind;
  if (typeof retryable === 'boolean') err.retryable = retryable;
  if (sessionId) err.sessionId = sessionId;
  return err;
}

const INVALID_SESSION_PATTERNS = [
  /session[^.\n]{0,60}(not found|does not exist|no longer exists|invalid|expired|missing|unknown|deleted)/i,
  /(not found|invalid|expired|unknown|missing|deleted)[^.\n]{0,40}session/i,
  /no such session/i,
  /unknown session/i,
  /会话.{0,20}(不存在|失效|过期|无效|已删除)/,
  /(不存在|失效|过期|无效|已删除).{0,10}会话/,
];

export function isInvalidSessionError(err) {
  if (err?.errorKind === 'invalid_session') return true;
  const message = String(err?.message || err || '');
  if (!message) return false;
  return INVALID_SESSION_PATTERNS.some((re) => re.test(message));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

const activeChildren = new Set();

export function registerActiveChild(child) {
  if (child && typeof child === 'object') activeChildren.add(child);
  return child;
}

export function unregisterActiveChild(child) {
  if (child) activeChildren.delete(child);
}

export function getActiveChildCount() {
  return activeChildren.size;
}

/**
 * Kill every spawned model/verify child process tree still tracked (used on SIGINT/SIGTERM pause
 * so orphaned opencode/agy/verify processes cannot keep editing the worktree during a later --resume).
 */
export function killActiveChildren() {
  const children = [...activeChildren];
  activeChildren.clear();
  for (const child of children) {
    try {
      if (child.pid && isPidAlive(child.pid)) killProcessTree(child);
    } catch {
      // ignore cleanup failures
    }
  }
  return children.length;
}

export function classifyError(err) {
  const message = String(err?.message || err || '');

  if (err?.circuitBroken || err?.retryable === false) {
    return {
      retryable: false,
      category: 'non_retryable',
      reason: message.slice(0, 200),
    };
  }

  // Non-retryable patterns always take precedence over broad transient heuristics
  for (const re of NON_RETRYABLE_PATTERNS) {
    if (re.test(message)) {
      return {
        retryable: false,
        category: 'non_retryable',
        reason: message.slice(0, 200),
      };
    }
  }

  if (err?.errorKind === 'invalid_session' || isInvalidSessionError(err)) {
    return {
      retryable: true,
      category: 'invalid_session',
      reason: message.slice(0, 200),
    };
  }

  if (err?.errorKind === 'timeout_idle') {
    return {
      retryable: true,
      category: 'timeout_idle',
      reason: message.slice(0, 200),
    };
  }

  if (err?.errorKind === 'timeout_hard') {
    return {
      retryable: true,
      category: 'timeout_hard',
      reason: message.slice(0, 200),
    };
  }

  if (err?.errorKind === 'parse_error') {
    return {
      retryable: true,
      category: 'parse_error',
      reason: message.slice(0, 200),
    };
  }

  for (const re of TRANSIENT_NETWORK_PATTERNS) {
    if (re.test(message)) {
      return {
        retryable: true,
        category: 'transient_network',
        reason: message.slice(0, 200),
      };
    }
  }

  if (err?.retryable === true) {
    return {
      retryable: true,
      category: 'transient_unknown',
      reason: message.slice(0, 200),
    };
  }

  // Default to fail-fast on unrecognized errors so deterministic bugs don't burn retries
  return {
    retryable: false,
    category: 'non_retryable',
    reason: message.slice(0, 200),
  };
}

export function computeBackoffMs(category, attemptIndex, baseBackoffMs = 5000) {
  if (baseBackoffMs <= 0) return 0;
  if (category === 'timeout_hard' || category === 'timeout_idle' || category === 'parse_error') {
    return Math.min(baseBackoffMs, 2000);
  }
  // Exponential backoff for network/rate-limit: 5s -> 15s -> 45s (capped at 60s)
  return Math.min(baseBackoffMs * Math.pow(3, attemptIndex), 60_000);
}

export function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      return;
    } catch {
      // fall through
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
}

function defaultSleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withSmartRetry({
  fn,
  maxRetries = 2,
  baseBackoffMs = 5000,
  sleepFn = defaultSleep,
  onRetry = null,
}) {
  let lastError = null;
  let lastClassification = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await fn({ attempt, lastError, lastClassification });
    } catch (err) {
      const info = classifyError(err);
      err.classification = info;
      lastError = err;
      lastClassification = info;

      if (!info.retryable || attempt >= maxRetries) {
        throw err;
      }

      const delayMs = computeBackoffMs(info.category, attempt, baseBackoffMs);
      if (onRetry) {
        await onRetry({
          nextAttempt: attempt + 1,
          maxRetries,
          info,
          delayMs,
          err,
        });
      }
      await sleepFn(delayMs);
    }
  }

  throw lastError;
}
