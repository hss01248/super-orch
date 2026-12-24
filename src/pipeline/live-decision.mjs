/**
 * Single source of truth for whether Stage 7 Live Verify is enabled and why it was skipped.
 * Keeps `configEnabled`, `planEnabled`, `hasCases`, and `reason` consistent across
 * input_gate, live_verify, and summary.md.
 */
export function resolveLiveVerifyDecision(config, planInfo = null) {
  const configEnabled = config?.liveVerify !== false;
  const planEnabled = Boolean(planInfo?.enabled);
  const caseCount = Array.isArray(planInfo?.allCases) ? planInfo.allCases.length : null;
  const hasCases =
    typeof planInfo?.casesFileExists === 'boolean'
      ? planInfo.casesFileExists && (caseCount === null || caseCount > 0)
      : Boolean(planInfo?.hasTestCasesFileField || (caseCount !== null && caseCount > 0));

  if (!configEnabled) {
    return {
      configEnabled: false,
      planEnabled,
      hasCases,
      enabled: false,
      reason: 'config_disabled',
    };
  }
  if (!planEnabled) {
    return {
      configEnabled: true,
      planEnabled: false,
      hasCases,
      enabled: false,
      reason: 'no_live_plan',
    };
  }
  if (planInfo?.casesFileExists === false && planInfo?.hasTestCasesFileField) {
    return {
      configEnabled: true,
      planEnabled: true,
      hasCases: false,
      enabled: true,
      reason: 'no_cases',
    };
  }
  return {
    configEnabled: true,
    planEnabled: true,
    hasCases,
    enabled: true,
    reason: 'enabled',
  };
}
