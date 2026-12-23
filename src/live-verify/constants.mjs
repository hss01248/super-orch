import path from 'node:path';

export const LIVE_VERIFY_DRIVERS = ['orca-browser', 'playwright', 'orca-computer', 'adb', 'deskdive'];
export const LIVE_VERIFY_SURFACES = ['backend', 'web', 'desktop', 'android'];
export const SURFACE_DRIVER_COMPAT = {
  backend: ['orca-browser', 'playwright'],
  web: ['orca-browser', 'playwright'],
  desktop: ['orca-computer', 'deskdive'],
  android: ['adb'],
};
export const DEFAULT_LIVE_CASES_FILE = '.ai/live-verify-cases.md';
export const LIVE_VERIFY_STEP_NAMES = [
  'live_verify',
  'live_fix',
  'live_triage',
  'audit_post_live',
  'fix_post_live',
];

export const LIVE_VERIFY_SECTION_RE = /^live\s+verification\s+plan$/i;
export const LIVE_VERIFY_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;
export const LIVE_VERIFY_NONE_RE = /^(?:[-*]\s+)?`?(?:none|n\/a|skip|无)`?[.!。]?$/i;
export const HARNESS_RESERVED_CASES_PATHS = new Set([
  '.ai/live-inputs.local.env',
  '.ai/plan.md',
  '.ai/state.json',
  '.ai/run.lock',
  '.ai/run.log',
  '.ai/task.md',
  '.ai/summary.md',
  '.ai/blocker.md',
  '.ai/replan-handoff.md',
  '.ai/e2e-report.md',
  '.ai/flow.json',
  '.ai/self-review.md',
  '.ai/self.diff',
  '.ai/live-fix-response.md',
  '.ai/fix-post-live-response.md',
  '.ai/final-stat.txt',
  '.ai/refine-prev-plan.md',
  '.ai/refine-plan.diff',
  '.ai/replan-context.diff',
  '.ai/verify-error.log',
  '.ai/report.md',
]);

export const KNOWN_FIELD_NAMES = new Map([
  ['driver', 'driver'],
  ['drivers', 'driver'],
  ['fallback', 'fallback'],
  ['gate', 'gate'],
  ['base suite', 'base_suite'],
  ['base suites', 'base_suite'],
  ['selected suite', 'selected_suites'],
  ['selected suites', 'selected_suites'],
  ['test cases file', 'test_cases_file'],
  ['test_cases_file', 'test_cases_file'],
  ['affected surfaces', 'affected_surfaces'],
  ['surface exemptions', 'surface_exemptions'],
  ['suite exemptions', 'suite_exemptions'],
  ['suite exemption', 'suite_exemptions'],
  ['target and preconditions', 'target_preconditions'],
  ['test data scope and forbidden actions', 'data_scope'],
  ['test cases', 'test_cases'],
  ['teardown', 'teardown'],
]);

export function normalizeLabel(raw) {
  return String(raw || '')
    .replace(/&/g, ' and ')
    .replace(/[-_/]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function isPlainNone(text) {
  const cleaned = String(text || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  if (!cleaned) return false;
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length !== 1) return false;
  return LIVE_VERIFY_NONE_RE.test(lines[0]);
}

export function normalizeRepoRelPath(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (
    (s.startsWith('`') && s.endsWith('`')) ||
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/\/+/g, '/');
  return s;
}

export function splitH2(markdown) {
  const source = String(markdown ?? '');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const preamble = [];
  const sections = [];
  let current = null;
  let fence = null;
  for (const line of lines) {
    const nextFence = stepFence(line, fence);
    const toggled = nextFence !== fence;
    if (!fence && !toggled && /^##\s+/.test(line)) {
      current = { heading: line, lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
    fence = nextFence;
  }
  return { eol, preamble, sections };
}

export function joinH2(parsed) {
  const lines = [...parsed.preamble];
  for (const section of parsed.sections) lines.push(section.heading, ...section.lines);
  return lines.join(parsed.eol);
}

export function stepFence(line, activeFence) {
  const match = String(line ?? '').match(/^\s{0,3}(`{3,}|~{3,})/);
  if (!match) return activeFence;
  const marker = match[1];
  const ch = marker[0];
  if (!activeFence) return { ch, len: marker.length };
  if (activeFence.ch === ch && marker.length >= activeFence.len && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
    return null;
  }
  return activeFence;
}
