import fs from 'node:fs';
import { getRuntimeRelPath } from '../../paths.mjs';
import {
  saveState,
} from '../../state.mjs';
import {
  PROMPTS,
} from '../../prompts.mjs';
import {
  acquireResourceLocks,
  evaluateLiveInputReadiness,
  evaluateLiveVerifyCoverage,
  parseLiveVerifyResult,
  probeLiveVerifyEnvironment,
  releaseResourceLocks,
  resolveResourceLockKeys,
  waitForHumanAction,
} from '../../live-verify.mjs';
import {
  createTypedError,
} from '../../retry.mjs';
import {
  computeLiveVerifyMetrics,
} from '../../stats.mjs';
import {
  restoreProtectedAiFiles,
  snapshotProtectedAiFiles,
} from '../../pipeline/guards.mjs';

const DEFAULT_LIVE_VERIFY_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_AUTO_LIVE_VERIFY_TIMEOUT_MS = 30 * 60 * 1000;

export function resolveEffectiveLiveVerifyTimeoutMs(
  baseTimeoutMs,
  { affectedSurfaces = [], drivers = [] } = {},
) {
  const base = Number.isFinite(baseTimeoutMs) && baseTimeoutMs > 0 ? baseTimeoutMs : DEFAULT_LIVE_VERIFY_TIMEOUT_MS;
  // Respect explicit user overrides.
  if (base !== DEFAULT_LIVE_VERIFY_TIMEOUT_MS) return base;
  const surfaces = new Set(
    (Array.isArray(affectedSurfaces) ? affectedSurfaces : []).map((s) => String(s || '').toLowerCase()),
  );
  const driverSet = new Set(
    (Array.isArray(drivers) ? drivers : []).map((d) => String(d || '').toLowerCase()),
  );
  let extraMs = 0;
  if (surfaces.size >= 2) {
    extraMs += (surfaces.size - 1) * 5 * 60 * 1000;
  }
  if (surfaces.has('android') || driverSet.has('adb')) {
    extraMs += 5 * 60 * 1000;
  }
  return Math.min(MAX_AUTO_LIVE_VERIFY_TIMEOUT_MS, base + extraMs);
}

export async function runStage7VerifyPhase(ctx, s7) {
  const {
    callOpencode,
    config,
    cwd,
    deps,
    drainBtwQueue,
    ensureReviewMetrics,
    getCasesExtraExcludes,
    getCurrentRedactionValues,
    getLiveAssetsProtectionEntries,
    getLiveCasesProtectionEntries,
    getStage7LiveEnvContext,
    git,
    logger,
    mode,
    normalizeStage7HumanRecord,
    notifyStage7HumanOnce,
    orca,
    pauseLiveVerifyHuman,
    redactWithCurrentSecrets,
    reportOrcaAgentStatus,
    resume,
    stage7ReportPath,
    state,
    syncOrcaBadge,
    verify,
  } = ctx;
  let {
    effectiveDriversFor,
    fingerprint,
    fingerprintChanged,
    mergeCaseLists,
    planInfo,
    progress,
  } = s7;

          // phase === 'verify' || phase === 'final_verify'
          const attemptPhase = progress.phase === 'final_verify' ? 'final_verify' : 'verify';
          const effectiveDrivers = effectiveDriversFor(planInfo, Boolean(progress.fallbackToDeskdive));
          const probePlanInfo = { ...planInfo, drivers: effectiveDrivers };
          const probeFn =
            typeof deps.probeLiveEnv === 'function' ? deps.probeLiveEnv : probeLiveVerifyEnvironment;
          let probeRes;
          try {
            probeRes = await probeFn({
              cwd,
              planInfo: probePlanInfo,
              orca,
              execSyncFn: deps.execSyncFn,
            });
          } catch (probeErr) {
            probeRes = {
              ok: false,
              blockedReason: `probe_error:${probeErr?.message || probeErr}`,
              humanAction: '真实环境探测失败，请修复环境后运行 super-orch --resume',
              details: null,
            };
          }
          if (!probeRes || probeRes.ok !== true) {
            const blockedReason = probeRes?.blockedReason || 'env_probe_failed';
            const humanAction =
              probeRes?.humanAction || '修复真实环境前置条件后运行 super-orch --resume';
            state.liveVerifyStatus = 'env_blocked';
            pauseLiveVerifyHuman({
              kind: 'live_verify_env_blocked',
              tag: '环境未就绪',
              humanAction,
              blockedReason,
              reason: 'env_probe_failed',
              extra: { status: 'ENV_BLOCKED', phase: attemptPhase },
            });
          }

          const gateRequired =
            config.liveVerifyGate === 'gated' ||
            planInfo.gate === 'gated' ||
            Boolean(progress.fallbackToDeskdive);
          if (gateRequired && !state.liveVerifyGateApproved) {
            const desk = effectiveDrivers.includes('deskdive');
            const tag = desk ? '切DeskDive' : '前台门控';
            const humanAction = desk
              ? '自绘界面需接管鼠标，请释放鼠标后运行 super-orch --resume'
              : '当前为前台门控模式，请释放鼠标并保持目标应用前台后运行 super-orch --resume';
            const comment = desk
              ? `🙋 [切DeskDive] ${humanAction}`
              : `🙋 [前台门控] ${humanAction}`;
            pauseLiveVerifyHuman({
              kind: 'live_verify_gate',
              tag,
              humanAction,
              comment,
              blockedReason: desk ? 'deskdive_mouse_takeover_gate' : 'foreground_gate',
              reason: 'gate',
              extra: { fallbackToDeskdive: Boolean(progress.fallbackToDeskdive) },
            });
          }

          const lockKeys = resolveResourceLockKeys(planInfo, {
            forceDeskdive: Boolean(progress.fallbackToDeskdive),
          });
          const lockRes = acquireResourceLocks(lockKeys, {
            ...(deps.lockDir !== undefined ? { lockDir: deps.lockDir } : {}),
            ...(deps.lockWaitMs !== undefined ? { waitMs: deps.lockWaitMs } : {}),
            ...(deps.lockPollMs !== undefined ? { pollMs: deps.lockPollMs } : {}),
          });
          if (!lockRes.ok) {
            pauseLiveVerifyHuman({
              kind: 'live_verify_lock_busy',
              tag: '资源锁占用',
              humanAction: `资源锁 ${lockRes.busyKey || 'unknown'} 正被其他 Worktree 占用，请等待释放后运行 super-orch --resume`,
              blockedReason: `resource_lock_busy:${lockRes.busyKey || 'unknown'}`,
              reason: 'lock_busy',
              extra: { busyKey: lockRes.busyKey || null },
            });
          }
          const lockHandles = lockRes.handles;
          let parsedRes = null;
          let attemptNum = progress.attempts;
          let executed = false;
          try {
            progress.attempts += 1;
            attemptNum = progress.attempts;
            state.sessions.coderLiveVerify = null;
            saveState(cwd, state);
            const skipPassedCases =
              progress.lastStatus === 'ENV_BLOCKED' ? [...progress.passedCases] : [];
            const previouslyFailedCases =
              progress.lastStatus === 'FAIL' ||
              (!progress.lastStatus &&
                Array.isArray(progress.failedCases) &&
                progress.failedCases.length > 0)
                ? [...progress.failedCases]
                : [];
            const deskMode = effectiveDrivers.includes('deskdive') || Boolean(progress.fallbackToDeskdive);
            const liveEnvCtx = getStage7LiveEnvContext();
            const liveCasesRelForPrompt =
              liveEnvCtx.planInfo.casesFileRelPath || planInfo.casesFileRelPath || planInfo.testCasesFileRaw || null;
            const prompt = PROMPTS.coderLiveVerify({
              attempt: attemptNum,
              phase: attemptPhase,
              passedCases: [...progress.passedCases],
              pendingCases: [...progress.pendingCases],
              previouslyFailedCases,
              skipPassedCases,
              fallbackToDeskdive: deskMode,
              driversUsed: [...progress.driversUsed],
              casesFile: liveCasesRelForPrompt,
              adbSerial: planInfo.adbSerial || null,
              androidPackage: planInfo.androidPackage || null,
              workspaceDir: cwd,
              prdEnabled: state.prdEnabled,
              steeringNotes: state.steeringNotes,
              activeSteering: state.activeSteering,
            });
            const beforeFp = fingerprint();
            const liveProtectedSnapshot = snapshotProtectedAiFiles(cwd, [
              'review-post-live.md',
              'review-post-live.diff',
              ...(state.prdEnabled ? ['prd.md'] : []),
              ...getLiveCasesProtectionEntries(),
              ...getLiveAssetsProtectionEntries(),
            ]);
            try {
              if (fs.existsSync(stage7ReportPath)) fs.unlinkSync(stage7ReportPath);
            } catch {
              // ignore stale report cleanup failure
            }
            executed = true;
            const effectiveTimeoutMs = resolveEffectiveLiveVerifyTimeoutMs(config.liveVerifyTimeoutMs, {
              affectedSurfaces: planInfo.affectedSurfaces,
              drivers: effectiveDrivers,
            });
            const res = await callOpencode({
              stageLabel: `live_verify_r${attemptNum}`,
              logicalStep: 'live_verify',
              sessionKey: 'coderLiveVerify',
              prompt,
              initialSessionId: null,
              title: `Super-Orch live_verify #${attemptNum}`,
              timeoutMs: effectiveTimeoutMs,
              extraEnv: liveEnvCtx.extraEnv,
              redactValues: liveEnvCtx.redactValues,
            });
            const afterFp = fingerprint();
            const restored = restoreProtectedAiFiles(cwd, liveProtectedSnapshot, {
              logger,
              stageLabel: `live_verify_r${attemptNum}`,
            });
            if (restored.length > 0) {
              ensureReviewMetrics().protectedAiRestoredCount += restored.length;
            }
            if (fingerprintChanged(beforeFp, afterFp)) {
              ensureReviewMetrics().sourceGuardTriggered += 1;
              saveState(cwd, state);
              throw createTypedError(
                'DeepSeek modified business source files during live_verify; refusing to continue. Restore repository files and run `super-orch --resume`.',
                { kind: 'non_retryable', retryable: false },
              );
            }
            parsedRes = parseLiveVerifyResult(res.text, { reportPath: stage7ReportPath });
            if (getCurrentRedactionValues().length > 0) {
              for (const key of ['summary', 'humanAction', 'blockedReason']) {
                if (typeof parsedRes[key] === 'string') {
                  parsedRes[key] = redactWithCurrentSecrets(parsedRes[key]);
                }
              }
              parsedRes.warnings = (parsedRes.warnings || []).map((w) => redactWithCurrentSecrets(String(w)));
              try {
                if (fs.existsSync(stage7ReportPath)) {
                  const rawReport = fs.readFileSync(stage7ReportPath, 'utf8');
                  const redactedReport = redactWithCurrentSecrets(rawReport);
                  if (redactedReport !== rawReport) fs.writeFileSync(stage7ReportPath, redactedReport, 'utf8');
                }
              } catch {
                // sanitized report best-effort
              }
            }
            for (const warning of parsedRes.warnings || []) {
              logger.warn(`[live_verify_r${attemptNum}] ${warning}`);
            }
          } finally {
            try {
              releaseResourceLocks(lockHandles);
            } catch {
              // ignore lock release failure
            }
            if (executed) state.liveVerifyGateApproved = false;
            saveState(cwd, state);
          }

          const priorLastStatus = typeof progress.lastStatus === 'string' ? progress.lastStatus : null;
          const priorPassedCases = Array.isArray(progress.passedCases) ? [...progress.passedCases] : [];
          const priorDriversUsed = Array.isArray(progress.driversUsed) ? [...progress.driversUsed] : [];
          const mergePriorProgress = priorLastStatus === 'ENV_BLOCKED';
          progress.lastStatus = parsedRes.status;
          progress.passedCases = mergePriorProgress
            ? mergeCaseLists(priorPassedCases, parsedRes.passedCases)
            : [...parsedRes.passedCases];
          progress.pendingCases = [...parsedRes.pendingCases];
          progress.failedCases = [...parsedRes.failedCases];
          progress.driversUsed = mergePriorProgress
            ? [...new Set([...priorDriversUsed, ...(Array.isArray(parsedRes.driversUsed) ? parsedRes.driversUsed : [])])]
            : [...new Set(Array.isArray(parsedRes.driversUsed) ? parsedRes.driversUsed : [])];
          state.liveVerifyStatus =
            parsedRes.status === 'ENV_BLOCKED' ? 'env_blocked' : 'failed';
          state.steps.live_verify = {
            ...(state.steps.live_verify && typeof state.steps.live_verify === 'object'
              ? state.steps.live_verify
              : {}),
            updatedAt: new Date().toISOString(),
            status: parsedRes.status,
            lastStatus: parsedRes.status,
            attempt: attemptNum,
            phase: attemptPhase,
            driversUsed: [...progress.driversUsed],
            passedCount: parsedRes.passedCount,
            failedCount: parsedRes.failedCount,
            blockedCount: parsedRes.blockedCount,
            passedCases: [...progress.passedCases],
            failedCases: [...parsedRes.failedCases],
            pendingCases: [...parsedRes.pendingCases],
            blockedReason: parsedRes.blockedReason,
            humanAction: parsedRes.humanAction,
            summary: parsedRes.summary,
          };
          saveState(cwd, state);
          logger.info(
            `[live_verify_r${attemptNum}] status=${parsedRes.status} (passed=${parsedRes.passedCount}, failed=${parsedRes.failedCount}, blocked=${parsedRes.blockedCount}${parsedRes.driversUsed.length ? `, drivers=${parsedRes.driversUsed.join('+')}` : ''})`,
          );
          const liveAttemptBtw = await drainBtwQueue({
            justFinishedStep: 'live_verify',
            nextPlannedStep:
              parsedRes.status === 'PASS'
                ? 'audit_post_live'
                : parsedRes.status === 'FAIL'
                  ? 'live_fix'
                  : 'live_verify',
          });
          if (liveAttemptBtw.restart) return { restart: true };

          if (
            parsedRes.fallbackRequested &&
            parsedRes.status === 'ENV_BLOCKED' &&
            planInfo.fallback === 'deskdive' &&
            Array.isArray(planInfo.drivers) &&
            planInfo.drivers.includes('orca-computer') &&
            !progress.fallbackToDeskdive
          ) {
            progress.fallbackToDeskdive = true;
            saveState(cwd, state);
            logger.warn(
              `[live_verify_r${attemptNum}] DeepSeek reported treeText degradation and requested DeskDive fallback; switching to gated DeskDive mode.`,
            );
            return { continue: true };
          }

          if (parsedRes.status === 'ENV_BLOCKED') {
            const action =
              parsedRes.humanAction ||
              (parsedRes.fallbackRequested
                ? '计划未允许 DeskDive 降级或环境仍不可用；请修复真实环境或调整计划后运行 super-orch --resume'
                : '请按现场提示完成人工操作后运行 super-orch --resume');
            const lower = action.toLowerCase();
            const tag =
              /登录|扫码|验证码|2fa|二次认证|认证|login|qr/.test(lower)
                ? '等待登录'
                : /鼠标|deskdive|自绘/.test(lower)
                  ? '切DeskDive'
                  : '环境阻断';
            if (parsedRes.fallbackRequested) {
              // Fallback requests that could not be applied (plan disallows it / already in DeskDive)
              // keep the legacy immediate needs_human pause; inline TTY waiting is only for
              // human-actionable ENV_BLOCKED (non fallback_requested) pauses.
              pauseLiveVerifyHuman({
                kind: 'live_verify_env_blocked',
                tag,
                humanAction: action,
                blockedReason: parsedRes.blockedReason || `env_blocked:${attemptNum}`,
                reason: 'env_blocked',
                summary: parsedRes.summary || null,
                extra: {
                  status: 'ENV_BLOCKED',
                  attempt: attemptNum,
                  blockedCount: parsedRes.blockedCount,
                  passedCases: [...progress.passedCases],
                  pendingCases: [...progress.pendingCases],
                  fallbackRequested: true,
                },
              });
            }
            const waitRecord = normalizeStage7HumanRecord({
              kind: 'live_verify_env_blocked',
              tag,
              humanAction: action,
              blockedReason: parsedRes.blockedReason || `env_blocked:${attemptNum}`,
              reason: 'env_blocked',
              summary: parsedRes.summary || null,
              status: 'ENV_BLOCKED',
              attempt: attemptNum,
              blockedCount: parsedRes.blockedCount,
              passedCases: [...progress.passedCases],
              pendingCases: [...progress.pendingCases],
              fallbackRequested: false,
            });
            state.liveVerifyNeedsHuman = waitRecord;
            state.liveVerifyStatus = 'env_blocked';
            state.status = 'needs_human';
            const waitEnvCtx = getStage7LiveEnvContext();
            const waitReadiness = evaluateLiveInputReadiness(
              waitEnvCtx.requiredInputs,
              waitEnvCtx.mergedEnv,
              {
                missingAssetRoots: waitEnvCtx.missingAssetRoots || [],
                missingFixtures: waitEnvCtx.missingFixtures || [],
              },
            );
            const configuredWaitTimeout = Number(config.liveHumanWaitTimeoutMs);
            const waitTimeoutMs =
              Number.isFinite(configuredWaitTimeout) && configuredWaitTimeout >= 0
                ? Math.trunc(configuredWaitTimeout)
                : 600000;
            const liveInputsRel = getRuntimeRelPath(cwd, 'live-inputs.local.env');
            state.liveVerifyWait = {
              active: true,
              startedAt: new Date().toISOString(),
              timeoutMs: waitTimeoutMs,
              inputsFile: liveInputsRel,
              humanAction: waitRecord.humanAction,
              missingEnvKeys: [...waitReadiness.missingEnvKeys],
              missingManualTasks: [...waitReadiness.missingManualTasks],
            };
            const waitStdin = deps.stdin !== undefined ? deps.stdin : process.stdin;
            const waitStdout = deps.stdout !== undefined ? deps.stdout : process.stdout;
            const waitUsesTty =
              deps.isTTY === false
                ? false
                : (deps.isTTY === true ||
                    Boolean(waitStdin && waitStdout && waitStdin.isTTY && waitStdout.isTTY)) &&
                  Boolean(waitStdin && typeof waitStdin.on === 'function');
            let waitCountIncremented = false;
            if (waitUsesTty) {
              progress.waitCount = Math.max(0, Number(progress.waitCount || 0) || 0) + 1;
              waitCountIncremented = true;
              state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            }
            saveState(cwd, state);
            await notifyStage7HumanOnce(waitRecord);
            if (waitUsesTty) {
              logger.info(
                `[Stage 7] 正在终端等待人工操作：${waitRecord.humanAction}。本地输入文件：${liveInputsRel}；缺失项：${
                  [
                    ...waitReadiness.missingEnvKeys,
                    ...waitReadiness.missingManualTasks,
                  ].join(', ') || '无'
                }（仅显示键名/任务名，不显示值）。按 Enter 继续重试，输入 q 退出后可用 --resume 续跑。`,
              );
            }
            const liveWaitFn =
              typeof deps.waitForHumanInput === 'function'
                ? deps.waitForHumanInput
                : waitForHumanAction;
            let waitRes;
            const waitStartedAt = Date.now();
            try {
              waitRes = await liveWaitFn({
                humanAction: waitRecord.humanAction,
                inputsFile: liveInputsRel,
                missingItems: waitReadiness.missingItems,
                timeoutMs: waitTimeoutMs,
                stdin: waitStdin,
                stdout: waitStdout,
                isTTY: deps.isTTY,
                signal: deps.waitSignal || deps.signal || null,
              });
            } catch {
              waitRes = { action: 'quit' };
            }
            if (waitUsesTty) {
              const waitedSec = Math.max(0, (Date.now() - waitStartedAt) / 1000);
              const priorWaitSec = Number(state.humanWaitSec);
              state.humanWaitSec = (Number.isFinite(priorWaitSec) && priorWaitSec > 0 ? priorWaitSec : 0) + waitedSec;
            }
            const waitAction = waitRes?.action || 'non_tty';
            if (waitAction === 'non_tty' && waitCountIncremented) {
              progress.waitCount = Math.max(0, Number(progress.waitCount || 0) - 1);
            }
            if (waitAction === 'continue') {
              const afterWaitCtx = getStage7LiveEnvContext();
              const afterWaitReadiness = evaluateLiveInputReadiness(
                afterWaitCtx.requiredInputs,
                afterWaitCtx.mergedEnv,
                {
                  missingAssetRoots: afterWaitCtx.missingAssetRoots || [],
                  missingFixtures: afterWaitCtx.missingFixtures || [],
                },
              );
              if (!afterWaitReadiness.ready) {
                const stillMissing = [
                  ...afterWaitReadiness.missingEnvKeys,
                  ...afterWaitReadiness.missingManualTasks,
                ];
                state.liveVerifyWait = {
                  ...state.liveVerifyWait,
                  active: false,
                  action: 'missing_inputs',
                  finishedAt: new Date().toISOString(),
                  missingEnvKeys: [...afterWaitReadiness.missingEnvKeys],
                  missingManualTasks: [...afterWaitReadiness.missingManualTasks],
                };
                state.liveVerifyNeedsHuman = normalizeStage7HumanRecord({
                  ...waitRecord,
                  comment: null,
                  humanAction: `${waitRecord.humanAction}（仍缺少输入: ${stillMissing.join(', ') || 'required inputs'}；请补充 ${liveInputsRel} 后运行 super-orch --resume）`,
                });
                state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
                saveState(cwd, state);
                const err = new Error(
                  `Live Verify paused for human action (${state.liveVerifyNeedsHuman.kind}): ${state.liveVerifyNeedsHuman.humanAction}. Run \`super-orch --resume\` after resolving it.`,
                );
                err.needsHuman = true;
                err.retryable = false;
                err.stage7Human = true;
                throw err;
              }
              state.liveVerifyWait = {
                ...state.liveVerifyWait,
                active: false,
                action: 'continue',
                finishedAt: new Date().toISOString(),
              };
              state.liveVerifyNeedsHuman = null;
              state.status = 'running';
              state.error = null;
              state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
              saveState(cwd, state);
              if (typeof syncOrcaBadge === 'function') {
                syncOrcaBadge({
                  icon: '⏳',
                  tag: 'live_verify',
                  comment: `Super-Orch [阶段7] 人工输入已就绪，继续 live_verify (attempt=${attemptNum})`,
                  workspaceStatus: 'in-progress',
                  unread: false,
                });
              }
              if (typeof reportOrcaAgentStatus === 'function') {
                await reportOrcaAgentStatus({ state: 'working' });
              }
              logger.ok(
                '[Stage 7] 人工输入已就绪，重新获取资源锁并继续 live_verify（保留已通过用例/已用驱动，不消耗 live_fix 轮次）。',
              );
              return { continue: true };
            }
            state.liveVerifyWait = {
              ...state.liveVerifyWait,
              active: false,
              action: waitAction,
              finishedAt: new Date().toISOString(),
            };
            state.liveVerifyMetrics = computeLiveVerifyMetrics(state);
            saveState(cwd, state);
            const err = new Error(
              `Live Verify paused for human action (${waitRecord.kind}): ${waitRecord.humanAction}. Run \`super-orch --resume\` after resolving it.`,
            );
            err.needsHuman = true;
            err.retryable = false;
            err.stage7Human = true;
            err.stage7AlreadyNotified = true;
            throw err;
          }

          if (parsedRes.status === 'PASS') {
            const coverageCheck = evaluateLiveVerifyCoverage(planInfo, parsedRes, {
              plannedDrivers: planInfo.drivers,
              cumulativeDriversUsed: [...progress.driversUsed],
              cumulativePassedCases: [...progress.passedCases],
              fallbackToDeskdive: Boolean(progress.fallbackToDeskdive),
            });
            if (!coverageCheck.ok || coverageCheck.coverageGap) {
              const gapSummary = `Live Verify coverage gap: ${coverageCheck.notes.join('; ') || 'required coverage missing'}`;
              state.liveVerifyStatus = 'failed';
              pauseLiveVerifyHuman({
                kind: 'live_verify_coverage_gap',
                tag: '覆盖缺口',
                humanAction: `${gapSummary}。请补齐受影响端 E2E 用例/环境后运行 super-orch --resume`,
                blockedReason: `live_verify_coverage_gap:surfaces=${coverageCheck.missingSurfaces.join(',') || 'none'};drivers=${coverageCheck.missingDrivers.join(',') || 'none'}`,
                reason: 'coverage_gap',
                summary: gapSummary,
                extra: {
                  coverageGap: true,
                  missingSurfaces: [...coverageCheck.missingSurfaces],
                  missingDrivers: [...coverageCheck.missingDrivers],
                  passedCases: [...progress.passedCases],
                  pendingCases: [...progress.pendingCases],
                },
              });
            }
            state.liveVerifyStatus = 'passed';
            if (attemptPhase === 'final_verify') {
              const postAuditStep = state.steps.audit_post_live || {};
              const postBlocking = Number(postAuditStep.blockingCount || 0);
              if (config.strictAudit && postBlocking > 0) {
                pauseLiveVerifyHuman({
                  kind: 'post_live_strict_audit_gate',
                  tag: '终审门控',
                  humanAction: `增量终审仍有 ${postBlocking} 个 blocking 未复审，请修复代码/验证后运行 super-orch --resume`,
                  blockedReason: `post_live_strict_audit_gate:blocking=${postBlocking}`,
                  reason: 'strict_audit_gate',
                  summary: postAuditStep.summary || null,
                  extra: {
                    blockingCount: postBlocking,
                    blockingIds: postAuditStep.blockingIds || [],
                  },
                });
              }
              progress.phase = 'done';
              saveState(cwd, state);
              return { continue: true };
            }
            const preCp = progress.preLiveCp;
            const latestLiveCp =
              progress.latestLiveCp || state.checkpoints.cp6 || state.checkpoints.cp5 || null;
            const refChanged = Boolean(preCp && latestLiveCp && preCp !== latestLiveCp);
            const worktreeChanged = Boolean(
              preCp &&
                typeof git.hasWorkingChanges === 'function' &&
                git.hasWorkingChanges(cwd, { extraExcludes: getCasesExtraExcludes() }),
            );
            const needsPostAudit = Boolean(
              progress.liveFixMadeChanges &&
                config.postLiveAudit !== false &&
                (refChanged || worktreeChanged || !preCp),
            );
            if (needsPostAudit) {
              progress.phase = 'audit_post_live';
              saveState(cwd, state);
              logger.info(
                '[live_verify] PASS after live_fix code changes; scheduling incremental audit_post_live.',
              );
              return { continue: true };
            }
            progress.phase = 'done';
            saveState(cwd, state);
            return { continue: true };
          }

  return { action: 'fail', shared: { attemptNum, parsedRes } };
}
