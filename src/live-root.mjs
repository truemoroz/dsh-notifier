/**
 * Whether an agent is the exact live entry for an independent conversation.
 * DSH 0.3.0 removed `agents.roots()` and `agents.isOwnedBy()`; liveness is the
 * registry's exact instance and delegation is the durable Session origin.
 * @param {object} ctx - DSH context exposing `ctx.agents.get()`.
 * @param {object | undefined} agent - Candidate agent.
 * @returns {boolean} False for detached instances and delegated Sessions.
 */
export function isLiveRoot(ctx, agent) {
  if (agent === null || typeof agent !== 'object') return false
  let live
  try {
    live = ctx?.agents?.get?.(agent.id)
  } catch {
    return false
  }
  if (live !== agent) return false
  try {
    return agent.session?.header?.origin !== 'subagent'
  } catch {
    return false
  }
}
