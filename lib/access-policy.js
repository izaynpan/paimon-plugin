import { commandSynthetic } from "./command-bridge.js"
import { isGroupAllowed } from "./trigger.js"

// Existing conversations keep their original scene. Private trigger settings
// are checked on new events, not when delivering an already accepted reply.
export function sessionAllowed(session, config) {
  return Boolean(config.enabled && session) &&
    (session.scene !== "group" || isGroupAllowed(session.groupId, config))
}

// Do not cache this check: the caller supplies the latest configuration.
// Feature flags, endpoint changes and cancellation are specific to each job.
export function modelJobAllowed(job, config) {
  return sessionAllowed(job.session, config) && Boolean(config.deepseek?.apiKey) &&
    config.deepseek.apiKey === job.apiKey
}

// Shared by command routing and build analysis only. Capability and target
// authorization must still be performed by the respective feature.
export function commandEventAllowed(e, config) {
  return config.enabled === true && Boolean(e) && !e[commandSynthetic] &&
    String(e.user_id) !== String(e.self_id) &&
    (e.isGroup ? isGroupAllowed(e.group_id, config) : Boolean(e.isPrivate) && config.trigger?.privateTrigger !== false)
}
