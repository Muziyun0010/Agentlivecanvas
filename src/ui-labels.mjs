// Localized presentation adapters. The shared domain model and persisted values remain unchanged.
import { localizeLabels, uiText } from './i18n.mjs'
import { kinds as rawKinds, titleOf as rawTitleOf } from './project.mjs'
import { directions as rawDirections, sides as rawSides } from './editor-model.mjs'
import * as semantics from './project-semantics.mjs'
import * as management from './management.mjs'
import { layoutModes as rawLayoutModes } from './research-actions.mjs'
import { activityLabels as rawActivityLabels } from './collaboration-activity.mjs'
import { attentionLabels as rawAttentionLabels } from './project-attention.mjs'
import { listenerStateLabels as rawListenerStateLabels, discussionWorkerWait as rawDiscussionWorkerWait } from './worker-listener-status.mjs'

export const kinds = localizeLabels(rawKinds)
export const directions = localizeLabels(rawDirections)
export const sides = localizeLabels(rawSides)
export const semanticStatuses = localizeLabels(semantics.semanticStatuses)
export const semanticRelationLabels = localizeLabels(semantics.semanticRelationLabels)
export const semanticFreshnessLabels = localizeLabels(semantics.semanticFreshnessLabels)
export const semanticBasisChangeLabels = localizeLabels(semantics.semanticBasisChangeLabels)
export const temporalClasses = localizeLabels(semantics.temporalClasses)
export const artifactLifecycles = localizeLabels(semantics.artifactLifecycles)
export const managementCapabilities = localizeLabels(management.managementCapabilities)
export const taskStates = localizeLabels(management.taskStates)
export const basisDispositions = localizeLabels(management.basisDispositions)
export const layoutModes = localizeLabels(rawLayoutModes)
export const activityLabels = localizeLabels(rawActivityLabels)
export const attentionLabels = localizeLabels(rawAttentionLabels)
export const listenerStateLabels = localizeLabels(rawListenerStateLabels)
export const discussionWorkerWait = (...args) => uiText(rawDiscussionWorkerWait(...args))
export function titleOf(node) {
  const title = rawTitleOf(node)
  return node?.text?.trim() ? title : uiText(title)
}
