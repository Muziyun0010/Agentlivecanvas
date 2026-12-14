import { CollaborationError, proposalExperimentEvidence, proposalIdentity } from './server-collaboration.mjs'

import { canRenewProposal } from './server-proposal-renewal.mjs'

const schema = `
  CREATE TABLE IF NOT EXISTS collaboration_proposal_version (
    project_id TEXT NOT NULL, id TEXT NOT NULL, review_id TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (project_id, id, review_id)
  );
  CREATE TABLE IF NOT EXISTS collaboration_proposal (
    project_id TEXT NOT NULL, id TEXT NOT NULL, review_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'dismissed')),
    resolved_at TEXT, body TEXT NOT NULL,
    PRIMARY KEY (project_id, id, review_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS collaboration_proposal_pending
    ON collaboration_proposal(project_id, id) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS collaboration_proposal_receipts
    ON collaboration_proposal(project_id, resolved_at DESC) WHERE status <> 'pending';
`

const decode = row => row && JSON.parse(row.body)
const receipt = row => row && { ...decode(row), status: row.status, resolvedAt: row.resolved_at }

export function createProposalStore(db, { transact, readAt, readProject }) {
  transact(() => {
    const columns = db.prepare('PRAGMA table_info(collaboration_proposal)').all()
    if (columns.length && !columns.some(column => column.name === 'review_id')) {
      db.exec('ALTER TABLE collaboration_proposal RENAME TO collaboration_proposal_legacy')
      db.exec(schema)
      db.exec(`INSERT INTO collaboration_proposal (project_id, id, review_id, status, body)
        SELECT project_id, id, COALESCE(json_extract(body, '$.reviewId'), ''), 'pending', body
        FROM collaboration_proposal_legacy ORDER BY rowid;
        DROP TABLE collaboration_proposal_legacy;`)
    } else db.exec(schema)
  })

  const list = db.prepare(`SELECT body FROM collaboration_proposal
    WHERE project_id = ? AND status = 'pending' ORDER BY rowid`)
  const count = db.prepare(`SELECT count(*) AS count FROM collaboration_proposal WHERE project_id = ? AND status = 'pending'`)
  const pending = db.prepare(`SELECT body FROM collaboration_proposal WHERE project_id = ? AND id = ? AND status = 'pending'`)
  const insert = db.prepare(`INSERT INTO collaboration_proposal (project_id, id, review_id, status, body)
    VALUES (?, ?, ?, 'pending', ?)`)
  const replace = db.prepare(`UPDATE collaboration_proposal SET review_id = ?, body = ?
    WHERE project_id = ? AND id = ? AND status = 'pending' AND body = ?`)
  const resolve = db.prepare(`UPDATE collaboration_proposal SET status = ?, resolved_at = ?, body = ?
    WHERE project_id = ? AND id = ? AND status = 'pending' AND body = ?`)
  const exact = db.prepare(`SELECT status, resolved_at, body FROM collaboration_proposal
    WHERE project_id = ? AND id = ? AND review_id = ? AND status <> 'pending'`)
  const latest = db.prepare(`SELECT status, resolved_at, body FROM collaboration_proposal
    WHERE project_id = ? AND id = ? AND status <> 'pending' ORDER BY resolved_at DESC, rowid DESC LIMIT 1`)
  const countResolved = db.prepare(`SELECT count(*) AS count FROM collaboration_proposal WHERE project_id = ? AND status <> 'pending'`)
  const page = db.prepare(`SELECT status, resolved_at, body FROM collaboration_proposal
    WHERE project_id = ? AND status <> 'pending' ORDER BY resolved_at DESC, rowid DESC LIMIT ? OFFSET ?`)

  const reopenRow = db.prepare(`UPDATE collaboration_proposal SET status = 'pending', resolved_at = NULL, review_id = ?, body = ?
    WHERE project_id = ? AND id = ? AND review_id = ? AND status = ?`)
  const version = db.prepare('SELECT body FROM collaboration_proposal_version WHERE project_id = ? AND id = ? AND review_id = ?')
  const archive = db.prepare('INSERT OR REPLACE INTO collaboration_proposal_version (project_id, id, review_id, body) VALUES (?, ?, ?, ?)')
  function archiveCandidate(projectId, proposal) {
    if (!proposal.reviewId) return
    // The original submission is retained by its own review; never recursively copy the review chain.
    const { submittedPatch, ...snapshot } = proposal
    archive.run(projectId, proposal.id, proposal.reviewId, JSON.stringify(snapshot))
  }
  const readPending = (projectId, id) => decode(pending.get(projectId, id))
  function reopen(projectId, id, reviewId, expectedStatus, restored, limit) {
    if (readPending(projectId, id)) throw new CollaborationError(409, '同名待审提案已存在，无法撤回。')
    if (count.get(projectId).count >= limit) throw new CollaborationError(429, '待处理提案数量已达上限。')
    return reopenRow.run(restored.reviewId, JSON.stringify(restored), projectId, id, reviewId, expectedStatus).changes === 1
  }
  function settle(projectId, proposal, status, resolvedRevision, committedWorld, resolution) {
    const experimentEvidence = status === 'applied' && committedWorld && proposalExperimentEvidence(proposal, committedWorld)
    const body = { ...proposalIdentity(proposal), resolvedRevision, ...(resolution&&{resolution}), ...(experimentEvidence && { experimentEvidence }) }
    const changed = resolve.run(status, new Date().toISOString(), JSON.stringify(body), projectId, proposal.id,
      JSON.stringify(proposal)).changes === 1
    if (changed) archiveCandidate(projectId, proposal)
    return changed
  }

  return {
    readPending, settle, reopen,
    version: (projectId, id, reviewId) => decode(version.get(projectId, id, reviewId)),
    project(projectId) {
      return {
        list: () => list.all(projectId).map(decode),
        count: () => count.get(projectId).count,
        get: id => readPending(projectId, id),
        version: (id, reviewId) => decode(version.get(projectId, id, reviewId)),
        insert(proposal, limit, withinInsert) {
          transact(() => {
            if (readPending(projectId, proposal.id)) throw new CollaborationError(409, '提案 ID 已被占用。')
            if (count.get(projectId).count >= limit) throw new CollaborationError(429, '待处理提案数量已达上限。')
            withinInsert?.()
            insert.run(projectId, proposal.id, proposal.reviewId, JSON.stringify(proposal))
          })
        },
        replace(previous, next, withinReplace) {
          return transact(() => {
            readAt(projectId, next.basedOnRevision)
            const changed = replace.run(next.reviewId, JSON.stringify(next), projectId, previous.id,
              JSON.stringify(previous)).changes === 1
            if (changed) { withinReplace?.(); archiveCandidate(projectId, previous) }
            return changed
          })
        },
        dismiss: (proposal,resolution) => transact(() => settle(projectId, proposal, 'dismissed', readProject(projectId).revision,undefined,resolution)),
        reopen: (id, reviewId, expectedStatus, restored, limit) => transact(() => reopen(projectId, id, reviewId, expectedStatus, restored, limit)),
        reopenInTx: (id, reviewId, expectedStatus, restored, limit) => reopen(projectId, id, reviewId, expectedStatus, restored, limit),
        receipt: (id, reviewId) => receipt(reviewId === undefined ? latest.get(projectId, id) : exact.get(projectId, id, reviewId)),
        receipts(offset, limit) {
          const read = () => {
            const total = countResolved.get(projectId).count
            const items = page.all(projectId, limit, offset).map(receipt)
            const next = offset + items.length
            return { items, offset, limit, total, nextOffset: next < total ? next : null }
          }
          return db.isTransaction ? read() : transact(read, { readOnly: true })
        },
      }
    },
  }
}
