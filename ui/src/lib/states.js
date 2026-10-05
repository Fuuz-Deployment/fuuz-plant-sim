/* Machine state language, shared by every view. Index order is contracts/lib/resolve.mjs STATES
 * (published as Status/State). Colours live in theme.css as --st-<State>. */
export const STATES = ['Idle', 'Starting', 'Running', 'Slow', 'Starved', 'Blocked', 'Changeover', 'PlannedDown', 'Fault', 'Maintenance'];
export const LABEL = { PlannedDown: 'Planned down' };
export const label = s => LABEL[s] || s;
export const PRODUCING = new Set(['Running', 'Slow']);
/* bands whose colour is light enough to need dark ink */
export const DARK_INK = new Set(['Starved', 'Slow', 'Blocked']);
export const stateVar = s => 'var(--st-' + (STATES.includes(s) ? s : 'Idle') + ')';

/* Exception ranking for the Floor: lower is worse. null = not an exception.
 * Fault and any severity-5 alarm first, then other alarms, then a line that cannot run
 * (Starved / Blocked), then Maintenance. */
export function exceptionRank(m) {
  const sev = Math.max(0, ...(m.alarms || []).map(a => a.severity || 0));
  if (m.state === 'Fault' || sev >= 5) { return 0; }
  if (sev >= 4) { return 1; }
  if (m.state === 'Starved' || m.state === 'Blocked') { return 2; }
  if (sev >= 3) { return 3; }
  if (m.state === 'Maintenance') { return 4; }
  return null;
}
export const RANK_WHY = ['Fault or critical alarm', 'Alarm', 'Cannot run', 'Warning', 'In maintenance'];
