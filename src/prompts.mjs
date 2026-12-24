export {
  PRD_TEMPLATE,
  PLAN_TEMPLATE,
  DEPLOY_PLAN_TEMPLATE,
  LIVE_CASES_TEMPLATE,
  REFINE_ASK_SCHEMA,
  REFINE_ANSWER_SCHEMA,
  AUDIT_VERDICT_SCHEMA,
  REPLAN_DECISION_SCHEMA,
  LIVE_VERIFY_SCHEMA,
  LIVE_TRIAGE_SCHEMA,
} from './prompts/templates.mjs';
import { CORE_PROMPTS } from './prompts/core.mjs';
import { LIVE_PROMPTS } from './prompts/live.mjs';

export const PROMPTS = {
  ...CORE_PROMPTS,
  ...LIVE_PROMPTS,
};
