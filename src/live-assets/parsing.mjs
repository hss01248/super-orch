import fs from 'node:fs';
import path from 'node:path';
import {
  toPosixPath,
} from './constants.mjs';

export function normalizeDataModeValue(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw)
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  const token = cleaned.split(/[\s,，;；:：/|]+/)[0].trim();
  if (!token || ['none', 'n/a', 'na', '无'].includes(token)) return null;
  if (token === 'readonly' || token === 'read-only' || token === 'read_only') return 'readonly';
  if (token === 'isolated-write' || token === 'isolated_write' || token === 'isolatedwrite' || token === 'write') {
    return 'isolated-write';
  }
  if (token === 'destructive') return 'destructive';
  return token;
}

export function normalizeTierValue(raw) {
  if (raw === undefined || raw === null) return null;
  const token = String(raw).replace(/`/g, '').replace(/\*\*/g, '').trim().toLowerCase();
  if (!token) return null;
  if (['l0', 'smoke', 'l0-smoke', 'l0_smoke'].includes(token)) return 'smoke';
  if (['l1', 'core', 'l1-core', 'l1_core', 'core-flows'].includes(token)) return 'core';
  if (['l2', 'branch', 'l2-branch', 'l2_branch', 'branches'].includes(token)) return 'branch';
  if (['l3', 'regression', 'l3-regression', 'l3_regression', 'regressions'].includes(token)) return 'regression';
  return token;
}

export function normalizePromoteValue(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw)
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  const [headPart, ...rest] = cleaned.split(/[:：]/);
  const head = headPart.trim();
  const tail = rest.join(':').trim();
  if (head === 'none' || head === 'no' || head === 'skip' || head === '无') return 'none';
  if (head === 'core' || head === 'l1' || head === 'l1-core') return 'core';
  if (head === 'branch' || head === 'l2') {
    const mod = tail.split(/\s+/)[0].trim();
    return mod ? `branch:${mod}` : 'branch';
  }
  if (head === 'regression' || head === 'regressions' || head === 'l3') {
    const mod = tail.split(/\s+/)[0].trim();
    return mod ? `regression:${mod}` : 'regression';
  }
  const alt = cleaned.match(/^(branch|regression)\s*[:：\/-]?\s+(.+)$/);
  if (alt) {
    const mod = alt[2].trim().split(/\s+/)[0];
    return mod ? `${alt[1]}:${mod}` : alt[1];
  }
  return cleaned;
}

export function parseCaseListTokens(rawValue) {
  let text = String(rawValue ?? '')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const out = [];
  for (const part of text.split(/[,，;；\s]+/)) {
    const token = part.trim().replace(/^["'\[]+|["'\]]+$/g, '');
    if (!token) continue;
    if (/^(?:none|n\/a|na|无|skip)$/i.test(token)) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

export function parseCasesFromText(text) {
  const cases = [];
  const lines = String(text || '').split(/\r?\n/);
  let current = null;
  let rawLines = [];
  let fence = null;
  const caseStartRe =
    /^\s*(?:[-*+]\s+)?(?:#{1,6}\s+)?(?:\*\*)?E2E-([A-Za-z0-9_-]+)(?:\*\*)?\s*(?:[:：–—-]\s*)?(.*)$/i;
  const stepsRe = /\bsteps?\b|步骤/i;
  const assertRe = /(?:assert(?:ion)?|expected(?:\s+result)?|断言|期望)\*{0,2}\s*[:：]/i;
  const surfaceRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?surface(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const driverRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?drivers?(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const accountRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?account(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const fixturesRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?fixtures?(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const dataModeRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?data[\s_-]*mode(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const promoteRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?promote(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const tierRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?tier(?:\*\*)?\s*[:：]\s*(.*)$/i;
  const teardownRe = /^\s*(?:[-*+]\s+)?(?:\*\*)?teardown(?:\*\*)?\s*[:：]\s*(.*)$/i;

  const finalize = () => {
    if (!current) return;
    current.valid = Boolean(current.hasSteps && current.hasAssert);
    current.rawText = rawLines.join('\n').trimEnd();
    current.raw = current.rawText;
    cases.push(current);
    current = null;
    rawLines = [];
  };

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = { ch: marker[0], len: marker.length };
      else if (fence.ch === marker[0] && marker.length >= fence.len && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(rawLine)) {
        fence = null;
      }
      if (current) rawLines.push(rawLine);
      continue;
    }
    if (fence) {
      if (current) rawLines.push(rawLine);
      continue;
    }
    const line = rawLine.trim();
    if (!line) {
      if (current) rawLines.push(rawLine);
      continue;
    }
    if (/^#{2,6}\s+/.test(line) && !/^#{2,6}\s+E2E-/i.test(line)) {
      finalize();
      continue;
    }
    const start = rawLine.match(caseStartRe);
    if (start) {
      finalize();
      current = {
        id: `E2E-${start[1]}`,
        title: (start[2] || '').trim(),
        hasSteps: stepsRe.test(line),
        hasAssert: assertRe.test(line),
        hasSurface: false,
        surface: null,
        driver: null,
        drivers: [],
        account: null,
        fixtures: [],
        dataMode: null,
        promote: null,
        tier: null,
        tierLabel: null,
        teardown: null,
        hasTeardown: false,
        valid: false,
        rawText: '',
        raw: '',
      };
      rawLines = [rawLine];
      continue;
    }
    if (!current) continue;
    rawLines.push(rawLine);
    const surfaceMatch = rawLine.match(surfaceRe);
    if (surfaceMatch) {
      const rawSurface = String(surfaceMatch[1] || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .trim();
      const surface = rawSurface.split(/[\s,，;；/|]+/)[0].trim().toLowerCase();
      current.surface = surface || null;
      current.hasSurface = Boolean(surface);
      continue;
    }
    const driverMatch = rawLine.match(driverRe);
    if (driverMatch) {
      const rawDriver = String(driverMatch[1] || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .replace(/\([^)]*\)/g, ' ')
        .trim();
      const tokens = [...new Set(parseCaseListTokens(rawDriver).map((t) => t.toLowerCase()))];
      current.drivers = tokens;
      current.driver = tokens.length > 1 ? tokens.join(', ') : tokens[0] || null;
      continue;
    }
    const accountMatch = rawLine.match(accountRe);
    if (accountMatch) {
      const rawAccount = String(accountMatch[1] || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .replace(/^["']|["']$/g, '')
        .trim();
      const token = rawAccount.split(/\s+(?:—|–|--|-)\s+|[\s,，;；]+/)[0].replace(/^["']|["']$/g, '');
      current.account = token || null;
      continue;
    }
    const fixturesMatch = rawLine.match(fixturesRe);
    if (fixturesMatch) {
      current.fixtures = parseCaseListTokens(fixturesMatch[1]);
      continue;
    }
    const dataModeMatch = rawLine.match(dataModeRe);
    if (dataModeMatch) {
      current.dataMode = normalizeDataModeValue(dataModeMatch[1]);
      continue;
    }
    const promoteMatch = rawLine.match(promoteRe);
    if (promoteMatch) {
      current.promote = normalizePromoteValue(promoteMatch[1]);
      continue;
    }
    const tierMatch = rawLine.match(tierRe);
    if (tierMatch) {
      current.tier = normalizeTierValue(tierMatch[1]);
      current.tierLabel = String(tierMatch[1] || '').replace(/[`*]/g, '').trim();
      continue;
    }
    const teardownMatch = rawLine.match(teardownRe);
    if (teardownMatch) {
      const cleaned = String(teardownMatch[1] || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .trim();
      current.teardown = cleaned;
      current.hasTeardown = Boolean(cleaned);
      continue;
    }
    if (stepsRe.test(line)) current.hasSteps = true;
    if (assertRe.test(line)) current.hasAssert = true;
  }
  finalize();
  return cases;
}

export function unquoteScalar(value) {
  let s = String(value ?? '').trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('`') && s.endsWith('`')) ||
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function parseInlineFrontmatterList(value) {
  let text = String(value ?? '').trim();
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  text = text.slice(1, -1).trim();
  if (!text) return [];
  const out = [];
  for (const part of text.split(',')) {
    const token = unquoteScalar(part);
    if (!token) continue;
    if (/^(?:none|n\/a|na|无)$/i.test(token)) continue;
    out.push(token);
  }
  return out;
}

/**
 * Zero-dependency lightweight YAML-style frontmatter parser for `.super-orch/live-tests` suites.
 * Supports scalar key: value, inline lists `[a, b]` and multi-line `- item` lists.
 */
export function parseSuiteFrontmatter(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/);
  const raw = {};
  let hasFrontmatter = false;
  let bodyStart = 0;
  if (lines.length > 0 && lines[0].trim() === '---') {
    let endIdx = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '---') {
        endIdx = i;
        break;
      }
    }
    if (endIdx > 0) {
      hasFrontmatter = true;
      bodyStart = endIdx + 1;
      let currentKey = null;
      for (let i = 1; i < endIdx; i += 1) {
        const rawLine = lines[i];
        if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
        const listMatch = rawLine.match(/^\s*[-*+]\s+(.*)$/);
        if (listMatch && currentKey) {
          if (!Array.isArray(raw[currentKey])) raw[currentKey] = [];
          const item = unquoteScalar(listMatch[1]);
          if (item) raw[currentKey].push(item);
          continue;
        }
        const kv = rawLine.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!kv) continue;
        const key = kv[1].trim();
        const rawVal = kv[2].trim();
        currentKey = key;
        if (!rawVal) {
          raw[key] = [];
          continue;
        }
        const inlineList = parseInlineFrontmatterList(rawVal);
        if (inlineList) {
          raw[key] = inlineList;
        } else if (/^(?:true|false)$/i.test(rawVal)) {
          raw[key] = /^true$/i.test(rawVal);
        } else {
          raw[key] = unquoteScalar(rawVal);
        }
      }
    }
  }
  const body = hasFrontmatter ? lines.slice(bodyStart).join('\n') : source;
  const toList = (value) => {
    if (Array.isArray(value)) return value.map((v) => unquoteScalar(v)).filter(Boolean);
    if (typeof value === 'string' && value.trim()) {
      return value
        .split(/[,，]+/)
        .map((v) => unquoteScalar(v))
        .filter(Boolean);
    }
    return [];
  };
  const paths = toList(raw.paths).map((p) => toPosixPath(p).replace(/^\.\/+/, ''));
  const surfaces = toList(raw.surfaces).map((s) => s.toLowerCase());
  const tags = toList(raw.tags);
  const requiresAccounts = toList(raw.requires_accounts ?? raw.requiresAccounts);
  const requiresFixtures = toList(raw.requires_fixtures ?? raw.requiresFixtures);
  const tier = normalizeTierValue(raw.tier);
  const moduleName = raw.module !== undefined ? String(unquoteScalar(raw.module)) : '';
  const defaultAccount = raw.default_account ?? raw.defaultAccount;
  const dataMode = normalizeDataModeValue(raw.data_mode ?? raw.dataMode);
  const normalized = {
    tier,
    module: moduleName,
    surfaces,
    paths,
    tags,
    default_account: defaultAccount ? unquoteScalar(defaultAccount) : null,
    data_mode: dataMode,
    requires_accounts: requiresAccounts,
    requires_fixtures: requiresFixtures,
  };
  return {
    hasFrontmatter,
    fields: raw,
    data: normalized,
    body,
    ...normalized,
  };
}

export function escapeRegExpChar(ch) {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

export function globToRegExp(pattern) {
  const src = toPosixPath(pattern || '').trim().replace(/^\.\/+/, '');
  let out = '^';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '*') {
      let j = i;
      while (j < src.length && src[j] === '*') j += 1;
      const count = j - i;
      if (count >= 2) {
        if (src[j] === '/') {
          out += '(?:.*/)?';
          i = j;
        } else {
          out += '.*';
          i = j - 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegExpChar(ch);
    }
  }
  out += '$';
  return new RegExp(out);
}

/**
 * Deterministic POSIX-normalized glob matcher supporting `*`, `**` and `?`.
 */
export function matchGlobPath(filePath, globPattern) {
  const file = toPosixPath(filePath).trim().replace(/^\.\/+/, '').replace(/\/+/g, '/');
  const pattern = toPosixPath(globPattern).trim().replace(/^\.\/+/, '').replace(/\/+/g, '/');
  if (!file || !pattern) return false;
  if (pattern === '**' || pattern === '**/*') return true;
  try {
    return globToRegExp(pattern).test(file);
  } catch {
    return false;
  }
}

export function parseEnvText(rawText) {
  const env = {};
  const raw = String(rawText ?? '').replace(/^\uFEFF/, '');
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/^export\s+/i, '').trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

export function readEnvFileSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return {};
    return parseEnvText(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

export function mergeLiveEnvLayers(...layers) {
  const out = {};
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue;
      if (out[key] === undefined || out[key] === null || String(out[key]).trim() === '') {
        out[key] = value;
      }
    }
  }
  return out;
}

export function readJsonFileSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return { exists: false, data: null, error: null };
    }
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return { exists: true, data: JSON.parse(raw), error: null };
  } catch (err) {
    return { exists: true, data: null, error: err?.message || String(err) };
  }
}

