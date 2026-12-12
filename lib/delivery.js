// Some adapters return a compound receipt even when individual sends failed.
// An ambiguous outcome must never cause an automatic second delivery.
const hasId = id => Array.isArray(id) ? id.length > 0 && id.every(hasId)
  : typeof id === 'string' ? Boolean(id.trim()) && id.trim() !== '0'
    : Number.isFinite(id) && id !== 0

export function deliveryStatus(result, requireId = false) {
  if (result === false) return 'failed'
  if (result == null || result instanceof Error) return 'uncertain'
  if (!requireId && (result === true || typeof result === 'number' && hasId(result))) return 'sent'
  const id = result.message_id ?? result.data?.message_id
  const rejected = Number.isInteger(result.retcode) && result.retcode !== 0 && result.retcode !== 1
  const ambiguous = result.error || result.status === 'failed' || result.retcode === 1
  const children = Array.isArray(result) ? result : result.data
  if (Array.isArray(children) && children.length) {
    const statuses = children.map(child => deliveryStatus(child, true))
    if (!hasId(id) && statuses.every(status => status === 'failed')) return 'failed'
    return !rejected && !ambiguous && statuses.every(status => status === 'sent') ? 'sent' : 'uncertain'
  }
  if (rejected && !hasId(id)) return 'failed'
  return !rejected && !ambiguous && hasId(id) ? 'sent' : 'uncertain'
}
