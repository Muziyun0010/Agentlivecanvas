export const activityTargetLimit = 12

export const activityLabels = {
  editing: '正在编辑',
  moving: '正在移动',
  resizing: '正在缩放对象',
  rotating: '正在旋转',
  connecting: '正在调整连线',
  drawing: '正在绘制',
  erasing: '正在擦除',
}

export function activityTargets(ids) {
  return [...new Set(ids.filter(Boolean))].slice(0, activityTargetLimit).sort()
}

export function canvasActivity(interaction) {
  const { mode, editingTarget, draggedIds, draftEdge, midpointDraft } = interaction
  if (midpointDraft) return { kind: 'connecting', ids: [midpointDraft.edgeId] }
  switch (mode) {
    case 'editing': return { kind: 'editing', ids: editingTarget ? [editingTarget.id] : [] }
    case 'dragging': return { kind: 'moving', ids: activityTargets(draggedIds) }
    case 'resizing': return { kind: 'resizing', ids: activityTargets(draggedIds) }
    case 'rotating': return { kind: 'rotating', ids: activityTargets(draggedIds) }
    case 'creating-edge':
    case 'reconnecting-edge':
      return { kind: 'connecting', ids: activityTargets([draftEdge?.reconnectingId, draftEdge?.source?.nodeId]) }
    case 'creating-ink':
    case 'creating-shape': return { kind: 'drawing', ids: [] }
    case 'erasing-ink': return { kind: 'erasing', ids: [] }
    default: return null
  }
}

export function presenceInteractionKey(interaction) {
  const activity = canvasActivity(interaction)
  return activity ? [activity.kind, ...activity.ids].join(',') : interaction.mode
}
