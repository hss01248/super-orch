export const BTW_CHANGE_TYPES = ['note_only', 'patch_tests', 'delta_implement', 'rollback_and_redo'];
export const BTW_CHANGE_PRIORITY = {
  note_only: 0,
  patch_tests: 1,
  delta_implement: 2,
  rollback_and_redo: 3,
};
const BTW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BTW_PLACEHOLDER_RE = /\[(?:TODO|TBD|OPEN|UNRESOLVED|PENDING)\]/i;

export { BTW_ID_RE, BTW_PLACEHOLDER_RE };
