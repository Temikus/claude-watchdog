// Detects a Claude Code session launched by an agent orchestrator. Its seats
// run unattended, so the watchdog's reviews, holds, and wake-ups only add noise.

// The variables each orchestrator sets in every seat it launches.
// RIGGED_SESSION_NAME is OpenRig's older name for OPENRIG_SESSION_NAME.
const ORCHESTRATORS = [
  { name: 'OpenRig', vars: ['OPENRIG_SESSION_NAME', 'RIGGED_SESSION_NAME'] },
];

// The orchestrator's name when this is one of its seats and the
// disable_in_orchestrators option is on (the default), otherwise null.
export function skippingOrchestrator(env = process.env) {
  const opt = env.CLAUDE_WATCHDOG_DISABLE_IN_ORCHESTRATORS
    ?? env.CLAUDE_PLUGIN_OPTION_DISABLE_IN_ORCHESTRATORS ?? '1';
  if (opt !== '1' && opt !== 'true') return null;
  const hit = ORCHESTRATORS.find(o => o.vars.some(v => env[v]));
  return hit ? hit.name : null;
}
