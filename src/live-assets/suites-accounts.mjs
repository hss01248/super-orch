import path from 'node:path';
import {
  LIVE_TIER_LABELS,
  LIVE_VERIFY_PLACEHOLDER_RE,
  normalizeRepoRelInput,
  toPosixPath,
} from './constants.mjs';
import {
  matchGlobPath,
  normalizeDataModeValue,
} from './parsing.mjs';

export function extractScopePaths(scopeText) {
  const tokens = new Set();
  const source = String(scopeText ?? '');
  for (const match of source.matchAll(/`([^`\r\n]+)`/g)) {
    const token = match[1].trim();
    if (token) tokens.add(token);
  }
  for (const rawLine of source.split(/\r?\n/)) {
    for (const match of rawLine.matchAll(
      /(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.@-]+|\b[A-Za-z0-9_-]+\.(?:java|kt|kts|gradle|xml|md|tsx?|jsx?|vue|mjs|cjs|json|ya?ml|toml|css|scss|html)\b/g,
    )) {
      const token = match[0].trim();
      if (token) tokens.add(token);
    }
  }
  const out = [];
  for (const raw of tokens) {
    let token = toPosixPath(raw).replace(/^\.\/+/, '').trim();
    if (!token || /^https?:/i.test(token) || token.includes(' ')) continue;
    token = token.replace(/:\d+(?:-\d+)?$/, '');
    if (!token) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

export function parseExemptionItem(line) {
  let cleaned = String(line || '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .trim();
  if (!cleaned) return null;
  if (/^(?:none|n\/a|skip|无)(?:\s|[.!。]|$)/i.test(cleaned)) return null;
  const hasPrefix = /^(?:suite|surface)\s*[:：]/i.test(cleaned);
  const prefixed = cleaned.match(/^(?:suite|surface)\s*[:：]\s*([^\s:：—–]+)\s*(?:[:：—–]|\s+-\s+)\s*(.*)$/i);
  let key = '';
  let reason = '';
  if (prefixed) {
    key = prefixed[1].trim();
    reason = prefixed[2].trim();
  } else if (hasPrefix) {
    const stripped = cleaned.replace(/^(?:suite|surface)\s*[:：]\s*/i, '').trim();
    key = stripped.split(/[\s:：—–]+/)[0] || '';
    return {
      surface: toPosixPath(key).replace(/^\.\/+/, '').replace(/\/+$/, '').toLowerCase(),
      key: toPosixPath(key).replace(/^\.\/+/, '').replace(/\/+$/, '').toLowerCase(),
      reason: '',
      valid: false,
    };
  } else {
    const sep = cleaned.match(/^(.*?)(?:\s*[:：]\s*|\s*—\s*|\s*–\s*|\s+-\s+)(.*)$/);
    if (sep) {
      key = sep[1].trim().split(/\s+/)[0] || '';
      reason = sep[2].trim();
    } else {
      key = cleaned.split(/\s+/)[0] || '';
      reason = '';
    }
  }
  key = toPosixPath(key).replace(/^\.\/+/, '').replace(/\/+$/, '').toLowerCase();
  const placeholder =
    !reason ||
    LIVE_VERIFY_PLACEHOLDER_RE.test(reason) ||
    /^(?:todo|tbd|changeme|placeholder|n\/a|none|待补充|待定)[.!。]?$/i.test(reason);
  return { surface: key, key, reason, valid: Boolean(key && reason && !placeholder) };
}

export function parseSuiteExemptionsField(text) {
  const items = [];
  const invalid = [];
  const raw = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  for (const rawLine of raw.split(/\r?\n/)) {
    const item = parseExemptionItem(rawLine);
    if (!item) continue;
    if (!item.valid) {
      invalid.push(item);
      continue;
    }
    if (!items.some((x) => x.surface === item.surface)) items.push(item);
  }
  return { items, invalid };
}

export function normalizeSuiteExemptions(suiteExemptions) {
  const items = [];
  const invalid = [];
  const add = (raw) => {
    if (!raw) return;
    if (typeof raw === 'string') {
      for (const line of raw.split(/\r?\n/)) {
        const item = parseExemptionItem(line);
        if (!item) continue;
        if (!item.valid) invalid.push(item);
        else if (!items.some((x) => x.surface === item.surface)) items.push(item);
      }
      return;
    }
    if (Array.isArray(raw)) {
      for (const entry of raw) add(entry);
      return;
    }
    if (typeof raw === 'object') {
      const key = toPosixPath(raw.surface ?? raw.suite ?? raw.target ?? raw.key ?? '').replace(/^\.\/+/, '').toLowerCase();
      const reason = String(raw.reason ?? '').trim();
      const placeholder =
        !reason ||
        LIVE_VERIFY_PLACEHOLDER_RE.test(reason) ||
        /^(?:todo|tbd|changeme|placeholder|n\/a|none|待补充|待定)[.!。]?$/i.test(reason);
      const valid = Boolean(key && reason && !placeholder && raw.valid !== false);
      const item = { ...raw, surface: key, key, reason, valid };
      if (valid) {
        if (!items.some((x) => x.surface === item.surface)) items.push(item);
      } else {
        invalid.push(item);
      }
    }
  };
  add(suiteExemptions);
  return { items, invalid };
}

export function suiteExemptedBy(suite, exemptions) {
  const rel = String(suite.relPath || '').toLowerCase();
  const basename = path.posix.basename(rel);
  const basenameNoExt = basename.replace(/\.md$/i, '');
  const mod = String(suite.module || '').toLowerCase();
  const tier = String(suite.tier || '').toLowerCase();
  const tierLabel = LIVE_TIER_LABELS[tier]?.toLowerCase();
  for (const ex of exemptions) {
    if (!ex || ex.valid === false) continue;
    const key = String(ex.surface ?? ex.key ?? ex.suite ?? ex.target ?? '')
      .replace(/`/g, '')
      .replace(/^\.\/+/, '')
      .replace(/\\/g, '/')
      .toLowerCase()
      .replace(/\/+$/, '');
    if (!key) continue;
    const stripped = key.replace(/^suite\s*[:：]\s*/, '');
    if (
      stripped === rel ||
      stripped === basename ||
      stripped === basenameNoExt ||
      (mod && (stripped === mod || stripped === `${tier}:${mod}` || stripped === `${tier}/${mod}`)) ||
      (tierLabel && stripped === tierLabel) ||
      rel.endsWith(`/${stripped}`) ||
      rel.endsWith(`/${stripped}.md`)
    ) {
      return true;
    }
  }
  return false;
}

export function scopeMatchesSuitePaths(scopePaths, suitePaths) {
  const paths = Array.isArray(suitePaths) ? suitePaths.filter(Boolean) : [];
  if (paths.length === 0) return [];
  const matched = [];
  for (const sp of scopePaths) {
    const candidates = [sp];
    if (sp.endsWith('/')) candidates.push(`${sp}__probe__`);
    else if (!path.posix.extname(sp) && !/[.*?]/.test(sp)) candidates.push(`${sp}/__probe__`, `${sp}/index`);
    for (const pattern of paths) {
      const hit = candidates.some((cand) => matchGlobPath(cand, pattern));
      if (hit && !matched.includes(pattern)) matched.push(pattern);
    }
  }
  return matched;
}

export function selectLiveSuitesForScope(
  assetsCtx,
  { scopeText = '', affectedSurfaces = [], selectedSuites = [], baseSuites = [], suiteExemptions = [] } = {},
) {
  const ctx = assetsCtx || {};
  const suites = Array.isArray(ctx.suites) ? ctx.suites : [];
  const scopePaths = extractScopePaths(scopeText);
  const affected = (Array.isArray(affectedSurfaces) ? affectedSurfaces : [])
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  const normalizeSelectionList = (rawList, out) => {
    const add = (raw) => {
      if (raw && typeof raw === 'object') {
        const p = normalizeRepoRelInput(raw.relPath ?? raw.path ?? '');
        if (p && !out.includes(p)) out.push(p);
      } else {
        const p = normalizeRepoRelInput(raw);
        if (p && !out.includes(p)) out.push(p);
      }
    };
    for (const entry of Array.isArray(rawList) ? rawList : rawList ? [rawList] : []) add(entry);
    return out;
  };
  const normalizedSelected = normalizeSelectionList(selectedSuites, []);
  // Legacy `Base Suite` paths that point at `.super-orch/live-tests/suites/...` count as explicit suite selection.
  const normalizedBaseSuites = normalizeSelectionList(baseSuites, []);
  const exParsed = normalizeSuiteExemptions(suiteExemptions);
  const exemptions = exParsed.items;
  const invalidSuiteExemptions = exParsed.invalid;

  const suiteBasenameCounts = new Map();
  for (const suite of suites) {
    const base = path.posix.basename(String(suite.relPath || '').toLowerCase());
    suiteBasenameCounts.set(base, (suiteBasenameCounts.get(base) || 0) + 1);
  }
  const matchesSelected = (suite, sel, allowBasename) => {
    const rel = String(suite.relPath || '').toLowerCase();
    const s = String(sel || '').toLowerCase();
    if (!rel || !s) return false;
    if (rel === s) return true;
    if (s.includes('/')) return rel.endsWith(`/${s}`);
    const base = path.posix.basename(rel);
    if (base !== s) return false;
    if (!allowBasename) return false;
    return suiteBasenameCounts.get(base) === 1;
  };
  const selectedSuiteObjects = [];
  for (const sel of normalizedSelected) {
    const hit = suites.find((s) => matchesSelected(s, sel, true));
    if (hit && !selectedSuiteObjects.some((x) => x.relPath === hit.relPath)) selectedSuiteObjects.push(hit);
  }
  for (const sel of normalizedBaseSuites) {
    const hit = suites.find((s) => matchesSelected(s, sel, false));
    if (hit && !selectedSuiteObjects.some((x) => x.relPath === hit.relPath)) selectedSuiteObjects.push(hit);
  }
  const isSelected = (suite) => {
    if (normalizedSelected.some((sel) => matchesSelected(suite, sel, true))) return true;
    return normalizedBaseSuites.some((sel) => matchesSelected(suite, sel, false));
  };

  const recommendedSuites = [];
  const requiredSuites = [];
  const matchedSuites = [];
  const addRec = (suite, reason) => {
    if (recommendedSuites.some((x) => x.path === suite.relPath)) return;
    recommendedSuites.push({
      path: suite.relPath,
      tier: suite.tier,
      label: LIVE_TIER_LABELS[suite.tier] || suite.tier,
      module: suite.module || '',
      reason,
    });
  };
  const addReq = (suite, reason) => {
    if (requiredSuites.some((x) => x.path === suite.relPath)) return;
    requiredSuites.push({
      path: suite.relPath,
      tier: suite.tier,
      label: LIVE_TIER_LABELS[suite.tier] || suite.tier,
      module: suite.module || '',
      reason,
    });
  };

  for (const suite of suites) {
    const matchedPathPatterns = scopeMatchesSuitePaths(scopePaths, suite.paths);
    const tier = suite.tier;
    if (tier === 'smoke') {
      addRec(suite, 'L0 smoke baseline');
      continue;
    }
    if (tier === 'branch' || tier === 'regression') {
      if (matchedPathPatterns.length > 0) {
        matchedSuites.push({ path: suite.relPath, tier, matchedPaths: matchedPathPatterns });
        addRec(suite, `paths matched: ${matchedPathPatterns.join(', ')}`);
        addReq(suite, `paths matched: ${matchedPathPatterns.join(', ')}`);
      }
      continue;
    }
    if (tier === 'core') {
      const crossSurface = affected.length > 1;
      const hasCases = Number(suite.validCaseCount || 0) > 0 || (Array.isArray(suite.cases) && suite.cases.length > 0);
      if (matchedPathPatterns.length > 0 || (crossSurface && hasCases)) {
        const reason = matchedPathPatterns.length > 0
          ? `core paths matched: ${matchedPathPatterns.join(', ')}`
          : `cross-surface change (${affected.join(', ')})`;
        if (matchedPathPatterns.length > 0) {
          matchedSuites.push({ path: suite.relPath, tier, matchedPaths: matchedPathPatterns });
        }
        addRec(suite, reason);
        addReq(suite, reason);
      }
    }
  }

  const missingSelectedSuites = [];
  for (const req of requiredSuites) {
    const suite = suites.find((s) => s.relPath === req.path);
    if (!suite) continue;
    if (isSelected(suite)) continue;
    if (suiteExemptedBy(suite, exemptions)) continue;
    missingSelectedSuites.push(req.path);
  }
  const recommendedNotSelected = recommendedSuites
    .filter((r) => !r.path || r.tier !== 'smoke')
    .map((r) => r.path)
    .filter((p) => {
      if (!p) return false;
      const suite = suites.find((s) => s.relPath === p);
      return !(suite && isSelected(suite));
    });
  const ok = missingSelectedSuites.length === 0 && invalidSuiteExemptions.length === 0;
  return {
    ok,
    scopePaths,
    affectedSurfaces: affected,
    selectedSuites: normalizedSelected,
    baseSuites: normalizedBaseSuites,
    selectedSuiteObjects,
    recommendedSuites,
    recommendedSuitePaths: recommendedSuites.map((s) => s.path),
    requiredSuites,
    requiredSuitePaths: requiredSuites.map((s) => s.path),
    matchedSuites,
    missingSelectedSuites,
    missingRequiredSuites: missingSelectedSuites,
    recommendedNotSelected,
    suiteExemptions: exemptions,
    invalidSuiteExemptions,
    suitesByTier: {
      smoke: suites.filter((s) => s.tier === 'smoke').map((s) => s.relPath),
      core: suites.filter((s) => s.tier === 'core').map((s) => s.relPath),
      branch: suites.filter((s) => s.tier === 'branch').map((s) => s.relPath),
      regression: suites.filter((s) => s.tier === 'regression').map((s) => s.relPath),
    },
  };
}

export function findAccount(accounts, accountId) {
  if (!accountId) return null;
  const map = accounts && typeof accounts === 'object' && accounts.map ? accounts.map : accounts;
  if (Array.isArray(map)) {
    return (
      map.find((a) => String(a.id) === String(accountId)) ||
      map.find((a) => String(a.id).toLowerCase() === String(accountId).toLowerCase()) ||
      null
    );
  }
  if (map && typeof map === 'object') {
    if (map[accountId]) return map[accountId];
    const lower = String(accountId).toLowerCase();
    for (const [key, val] of Object.entries(map)) {
      if (key.toLowerCase() === lower || String(val?.id || '').toLowerCase() === lower) return val;
    }
  }
  return null;
}

export function validateAccountDataModes(cases = [], accounts = []) {
  const violations = [];
  const unknownAccounts = [];
  const accountSource = accounts && typeof accounts === 'object' && accounts.map ? accounts.map : accounts;
  const accountsEmpty = Array.isArray(accountSource)
    ? accountSource.length === 0
    : !accountSource ||
      typeof accountSource !== 'object' ||
      Object.keys(accountSource).filter((k) => k !== 'version' && k !== 'defaultAccount').length === 0;
  for (const c of Array.isArray(cases) ? cases : []) {
    if (!c) continue;
    const accountId = c.account || c.default_account || c._defaultAccount || null;
    if (!accountId) continue;
    const account = findAccount(accounts, accountId);
    if (!account) {
      if (!accountsEmpty) {
        unknownAccounts.push({ caseId: c.id || null, accountId: String(accountId) });
      }
      continue;
    }
    const accountMode = normalizeDataModeValue(account.dataMode ?? account.data_mode) || 'readonly';
    const caseMode = normalizeDataModeValue(c.dataMode ?? c.data_mode);
    if (accountMode === 'readonly' && (caseMode === 'isolated-write' || caseMode === 'destructive')) {
      violations.push({
        type: 'data_mode_violation',
        caseId: c.id || null,
        accountId: account.id || accountId,
        accountDataMode: accountMode,
        dataMode: caseMode,
        message: `Case ${c.id || '(unknown)'} requests DataMode ${caseMode} but account ${account.id || accountId} is readonly`,
      });
    }
  }
  Object.defineProperty(violations, 'ok', { value: violations.length === 0, enumerable: false, configurable: true });
  Object.defineProperty(violations, 'valid', { value: violations.length === 0, enumerable: false, configurable: true });
  Object.defineProperty(violations, 'violations', { value: violations, enumerable: false, configurable: true });
  Object.defineProperty(violations, 'unknownAccounts', { value: unknownAccounts, enumerable: false, configurable: true });
  return violations;
}

export function collectIsolatedWriteMissingTeardown(cases = []) {
  const out = [];
  for (const c of Array.isArray(cases) ? cases : []) {
    if (!c) continue;
    const mode = normalizeDataModeValue(c.dataMode ?? c.data_mode);
    if (mode !== 'isolated-write') continue;
    const rawTd = String(c.teardown ?? '').trim();
    const missing = !rawTd || /^(?:none|n\/a|na|skip|无|tbd|todo|待补充|待定)[.!。]?$/i.test(rawTd);
    if (missing) {
      out.push({ caseId: c.id || null, accountId: c.account || null, dataMode: mode });
    }
  }
  return out;
}

export function collectReferencedAccountIds({ cases = [], suites = [] } = {}) {
  const ids = [];
  const seen = new Set();
  const add = (raw) => {
    const id = String(raw ?? '').trim();
    if (!id) return;
    const lower = id.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    ids.push(id);
  };
  for (const c of Array.isArray(cases) ? cases : []) {
    if (c?.account) add(c.account);
  }
  for (const suite of Array.isArray(suites) ? suites : []) {
    if (!suite) continue;
    if (suite.default_account) add(suite.default_account);
    for (const id of Array.isArray(suite.requires_accounts) ? suite.requires_accounts : []) add(id);
    for (const c of Array.isArray(suite.cases) ? suite.cases : []) {
      if (c?.account) add(c.account);
    }
  }
  return ids;
}

export function collectAccountEnvInputs(accounts = [], accountIds = []) {
  const out = [];
  const seen = new Set();
  const add = (item, accountId, accountRole) => {
    const key = String(item?.key || '').trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return;
    const upper = key.toUpperCase();
    if (seen.has(upper)) return;
    seen.add(upper);
    out.push({
      kind: 'env',
      key,
      required: item.required !== false,
      secret: Boolean(item.secret),
      description: `account ${accountId}${accountRole ? ` (${accountRole})` : ''} required env`,
      source: `account:${accountId}`,
    });
  };
  for (const id of Array.isArray(accountIds) ? accountIds : []) {
    const acc = findAccount(accounts, id);
    if (!acc) continue;
    const envKeys = Array.isArray(acc.envKeys) ? acc.envKeys : [];
    for (const item of envKeys) add(item, acc.id || id, acc.role || '');
  }
  return out;
}

export function mergeRequiredHumanInputsWithAccounts(requiredInputs = {}, accounts = [], accountIds = []) {
  const base = {
    env: Array.isArray(requiredInputs?.env) ? requiredInputs.env.map((x) => ({ ...x })) : [],
    manual: Array.isArray(requiredInputs?.manual) ? requiredInputs.manual.map((x) => ({ ...x })) : [],
    errors: Array.isArray(requiredInputs?.errors) ? [...requiredInputs.errors] : [],
    duplicates: requiredInputs?.duplicates || { env: [], manual: [] },
  };
  base.items = [...base.env, ...base.manual];
  const existingEnv = new Set(base.env.map((item) => String(item?.key || '').toUpperCase()).filter(Boolean));
  for (const item of collectAccountEnvInputs(accounts, accountIds)) {
    if (existingEnv.has(item.key.toUpperCase())) continue;
    existingEnv.add(item.key.toUpperCase());
    base.env.push(item);
    base.items.push(item);
  }
  return base;
}


