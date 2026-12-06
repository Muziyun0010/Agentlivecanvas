export const workerProgressPhases = ['starting', 'working', 'command', 'files', 'tool', 'reply']
export const workerFileKinds = ['added', 'modified', 'deleted']
export const maxWorkerAttemptTokens = 1_000_000_000
export const validWorkerAttemptTokens = value =>
  Number.isSafeInteger(value) && value >= 0 && value <= maxWorkerAttemptTokens
const credentialSegment = /^(?:\.env(?:\.|$)|\.(?:git|aws|ssh|gnupg|codex|docker|kube|npmrc|netrc|pypirc|git-credentials)$|\.?(?:credentials?|secrets?|tokens?|service[-_]account)(?:[._-]|$)|auth\.json$|known_hosts$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$))|\.(?:key|p12|pfx|ppk|kdbx|pem)$/i

export function isWorkerProgressPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 320 && path.isWellFormed() &&
    !/[\\:\u0000-\u001f\u007f<>?|*"#%]/.test(path) && path.split('/').every(part =>
      part && part === part.trim() && part !== '.' && part !== '..' && !credentialSegment.test(part))
}
