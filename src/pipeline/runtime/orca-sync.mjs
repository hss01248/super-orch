import fs from 'node:fs';
import path from 'node:path';
import { getRuntimePath, getRuntimeRelPath } from '../../paths.mjs';
import {
  saveState,
} from '../../state.mjs';
import {
  stripStatusPrefix,
} from '../../runners/orca.mjs';
import {
  computeLiveVerifyMetrics,
} from '../../stats.mjs';

export function createOrcaSyncHelpers(ctx) {
  const {
    cwd,
    orca,
    logger,
    redactWithCurrentSecrets,
  } = ctx;
  const getState = () => ctx.state;
  const orcaSyncBodyRef = {
    get activeOrcaHookTarget() { return ctx.activeOrcaHookTarget; },
    set activeOrcaHookTarget(v) { ctx.activeOrcaHookTarget = v; },
  };
  const orcaAgentHooksEnabled = orca?.agentHooksEnabled === true;
  const reportOrcaAgentStatus = async (payload) => {
    if (!orcaAgentHooksEnabled) return null;
    if (!orca || typeof orca.reportAgentStatus !== 'function') return null;
    const request = { ...payload };
    if (!request.target && ctx.activeOrcaHookTarget) request.target = ctx.activeOrcaHookTarget;
    try {
      return await orca.reportAgentStatus(request);
    } catch {
      return null;
    }
  };

  const queueOrcaWorking = () => {
    if (!orcaAgentHooksEnabled) return;
    if (!orca || typeof orca.reportAgentStatus !== 'function') return;
    try {
      const request = { state: 'working' };
      if (ctx.activeOrcaHookTarget) request.target = ctx.activeOrcaHookTarget;
      const pending = orca.reportAgentStatus(request);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
      // Orca hook sync is best-effort and must never break the pipeline.
    }
  };

  const ringOrcaBellFallback = (reportResult) => {
    if (reportResult && reportResult.ok === true) return;
    if (typeof logger.bell === 'function') {
      try {
        logger.bell();
      } catch {
        // ignore bell failures
      }
    }
  };

  const scheduleOrcaStatusRepost = ({
    state: statusState,
    question = null,
    header = 'Super-Orch',
    delayMs = 1500,
    expectedStatus = null,
    expectedErrorAt = null,
    expectedFinishedAt = null,
  } = {}) => {
    if (!orcaAgentHooksEnabled) return null;
    if (!orca || typeof orca.repostAgentStatusLater !== 'function') return null;
    try {
      return orca.repostAgentStatusLater({
        state: statusState,
        question,
        header,
        target: ctx.activeOrcaHookTarget || null,
        delayMs,
        statePath: getRuntimePath(cwd, 'state.json'),
        expectedStatus,
        expectedErrorAt,
        expectedFinishedAt,
      });
    } catch {
      return null;
    }
  };

  const syncOrcaBadge = ({ icon, tag = null, comment, workspaceStatus = 'in-progress', unread } = {}) => {
    const baseName = ctx.state.originalDisplayName ? stripStatusPrefix(ctx.state.originalDisplayName) : '';
    const displayName = baseName
      ? tag
        ? `${icon} [${tag}] ${baseName}`
        : `${icon} ${baseName}`
      : undefined;
    orca.setWorktreeStatus({
      displayName,
      comment,
      workspaceStatus,
      unread,
    });
    if (typeof orca.renameCurrentTerminal === 'function') {
      const tabTitle = tag ? `${icon} [${tag}] Super-Orch` : `${icon} Super-Orch`;
      orca.renameCurrentTerminal(tabTitle);
    }
    if (workspaceStatus === 'in-progress' && unread !== true) {
      queueOrcaWorking();
    }
  };

  const stage7ReportPath = getRuntimePath(cwd, 'e2e-report.md');
  const ensureStage7ReportGuide = (record = {}) => {
    try {
      if (fs.existsSync(stage7ReportPath) && fs.readFileSync(stage7ReportPath, 'utf8').trim()) {
        return false;
      }
    } catch {
      // fall through and write guide
    }
    const kind = record.kind || 'needs_human';
    const reason = record.blockedReason || record.reason || '需要人工处理真实环境/账号前提';
    const action = record.humanAction || '请处理人工阻断后运行 `super-orch --resume`';
    const lines = [
      '# Live Verify 现场指引 (On-Site Guide)',
      '',
      `- **Blocking Kind**: \`${kind}\``,
      `- **Blocked Reason**: ${reason}`,
      `- **Human Action**: ${action}`,
      '',
      '## 恢复步骤',
      '1. 按上方 Human Action 完成扫码登录 / 验证码 / 2FA / 释放鼠标 / 环境修复等人工操作。',
      '2. 在仓库根目录运行：`super-orch --resume`',
      '',
      '_Super-Orch 已落盘状态并释放资源锁退出，不会绕过登录或安全校验。_',
      '',
    ];
    try {
      fs.mkdirSync(path.dirname(stage7ReportPath), { recursive: true });
      fs.writeFileSync(stage7ReportPath, lines.join('\n'), 'utf8');
      return true;
    } catch {
      return false;
    }
  };

  const normalizeStage7HumanRecord = (record = {}) => {
    const kind = record.kind || 'live_verify_failed';
    const humanAction = redactWithCurrentSecrets(
      String(record.humanAction || '请处理人工阻断后运行 super-orch --resume').trim(),
    );
    const safeRecord = {
      ...record,
      summary: record.summary != null ? redactWithCurrentSecrets(String(record.summary)) : record.summary,
      blockedReason: record.blockedReason != null ? redactWithCurrentSecrets(String(record.blockedReason)) : record.blockedReason,
    };
    const tag =
      record.tag ||
      (/(?:登录|扫码|验证码|2fa|二次认证|认证|login|qr)/i.test(humanAction)
        ? '等待登录'
        : /(?:鼠标|deskdive|自绘)/i.test(humanAction)
          ? '切DeskDive'
          : kind === 'live_verify_failed'
            ? 'E2E失败'
            : kind === 'live_verify_coverage_gap'
              ? '覆盖缺口'
              : '人工确认');
    const rawComment =
      record.comment ||
      (tag === '切DeskDive' || tag === 'E2E失败'
        ? `🙋 [${tag}] ${humanAction}`
        : `🙋 [${tag}] ${humanAction}${/--resume/.test(humanAction) ? '' : ' · 完成后运行 super-orch --resume'}`);
    const comment = redactWithCurrentSecrets(String(rawComment));
    return { ...safeRecord, kind, tag, humanAction, comment };
  };

  const ensureResumeHint = (text) => {
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
    return /--resume/.test(cleaned) ? cleaned : `${cleaned} · 处理后运行 super-orch --resume 续跑`;
  };

  const notifyLiveVerifyHuman = (record = {}) => {
    const info = normalizeStage7HumanRecord(record);
    ensureStage7ReportGuide(info);
    syncOrcaBadge({
      icon: '🙋',
      tag: info.tag,
      comment: info.comment,
      workspaceStatus: 'in-progress',
      unread: true,
    });
    if (typeof orca.openFile === 'function') {
      try {
        orca.openFile(getRuntimeRelPath(cwd, 'e2e-report.md'), { focus: false });
      } catch {
        // ignore Orca open failures
      }
    }
    return info;
  };

  const notifyStage7HumanOnce = async (record = {}) => {
    const info = notifyLiveVerifyHuman(record);
    const question = ensureResumeHint(info.comment);
    const reportResult = await reportOrcaAgentStatus({
      state: 'needs_input',
      header: 'Super-Orch',
      question,
    });
    ringOrcaBellFallback(reportResult);
    logger.err(`${info.comment}`);
    logger.info(
      `Stage 7 paused (${info.kind}) — resolve "${info.humanAction}" (see ${getRuntimeRelPath(cwd, 'e2e-report.md')}) and run \`super-orch --resume\` to continue.`,
    );
    return { info, question };
  };

  const pauseLiveVerifyHuman = ({
    kind,
    tag = null,
    humanAction,
    blockedReason = null,
    reason = null,
    summary = null,
    comment = null,
    extra = {},
  }) => {
    const record = normalizeStage7HumanRecord({
      kind,
      tag,
      humanAction,
      blockedReason,
      reason,
      summary,
      comment,
      phase: ctx.state.liveVerifyProgress?.phase || 'verify',
      at: new Date().toISOString(),
      ...extra,
    });
    ctx.state.liveVerifyNeedsHuman = record;
    ctx.state.liveVerifyMetrics = computeLiveVerifyMetrics(ctx.state);
    saveState(cwd, ctx.state);
    const err = new Error(
      `Live Verify paused for human action (${record.kind}): ${record.humanAction}. Run \`super-orch --resume\` after resolving it.`,
    );
    err.needsHuman = true;
    err.retryable = false;
    err.stage7Human = true;
    throw err;
  };


  return {
    orcaAgentHooksEnabled,
    reportOrcaAgentStatus,
    queueOrcaWorking,
    ringOrcaBellFallback,
    scheduleOrcaStatusRepost,
    syncOrcaBadge,
    stage7ReportPath,
    ensureStage7ReportGuide,
    normalizeStage7HumanRecord,
    ensureResumeHint,
    notifyLiveVerifyHuman,
    notifyStage7HumanOnce,
    pauseLiveVerifyHuman,
  };
}
