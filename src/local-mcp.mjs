export const workbenchMcpName = 'agentlivecanvas'
// Existing Codex connections remain valid after the product rename.
export const legacyWorkbenchMcpName = 'research_workbench'

export function localMcpConnection(origin, projectId) {
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin ?? '') ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/.test(projectId ?? '')) return null
  const endpoint = new URL('/mcp', origin)
  endpoint.searchParams.set('projectId', projectId)
  const url = endpoint.href
  return { url, config: `[mcp_servers.${workbenchMcpName}]\nurl = ${JSON.stringify(url)}\n` }
}

export function codexWorkspaceLink(directory) {
  return `codex://threads/new?path=${encodeURIComponent(directory)}`
}
