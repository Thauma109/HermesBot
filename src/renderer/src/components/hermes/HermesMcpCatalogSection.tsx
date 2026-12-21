import { HermesMcpOAuthSection } from './HermesMcpOAuthSection'

/**
 * The upstream in-tree MCP catalog (/api/mcp/catalog & /api/mcp/catalog/install)
 * was removed in Hermes Gateway v1.0.0 (POST install returns HTTP 410).
 * Retain this wrapper solely to host MCP OAuth management without polling dead catalog routes.
 */
export function HermesMcpCatalogSection({
  accountId,
  refreshTrigger = 0,
  onInstalled
}: {
  accountId: string
  refreshTrigger?: number
  onInstalled: () => void
}) {
  return (
    <div className="space-y-4">
      <HermesMcpOAuthSection
        accountId={accountId}
        refreshKey={refreshTrigger}
        onAuthorized={onInstalled}
      />
    </div>
  )
}
