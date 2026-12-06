import { useEffect, useMemo, useState } from 'react'
import { semanticDue, semanticStatuses } from './project-semantics.mjs'

export const attentionLabels = {
  'question-review': '问题待复核',
  'basis-changed': '依据变更 · 待复验',
  expired: '时效已到 · 待复验',
  unchecked: '待验证',
  disputed: semanticStatuses.disputed,
  open: semanticStatuses.open,
  proposed: semanticStatuses.proposed,
}

export function projectAttention(world, now = Date.now()) {
  const due = new Map(semanticDue(world, now).map(({ id, freshness }) => [id, freshness]))
  const questionReviews = new Set(world.questionReviews?.map(row => row.id))
  const records = new Map()
  let nextExpiry = Infinity
  for (const node of world.nodes) {
    if (node.sourceId) continue
    const { id, semantic } = node
    const expiry = Date.parse(semantic?.expiresAt)
    if (expiry > now && expiry < nextExpiry) nextExpiry = expiry
    const freshness = due.get(id)
    const status = semantic?.status
    const reason = questionReviews.has(id) ? 'question-review'
      : freshness ?? (['disputed', 'open', 'proposed'].includes(status) ? status : undefined)
    const calm = !reason && Boolean(node.stable || status === 'verified' || semantic?.lifecycle === 'verified')
    if (reason || calm) records.set(id, { reason, calm, freshness })
  }
  return { records, nextExpiry }
}

export function useProjectAttention(world) {
  const [tick, setTick] = useState(0)
  const attention = useMemo(() => projectAttention(world), [world, tick])
  useEffect(() => {
    if (!Number.isFinite(attention.nextExpiry)) return
    const delay = Math.max(1, Math.min(attention.nextExpiry - Date.now() + 1, 2147483647))
    const timer = setTimeout(() => setTick(value => value + 1), delay)
    return () => clearTimeout(timer)
  }, [attention])
  return attention
}
