import { protocol } from 'electron'
import { buildIuiSandboxShellHtml, IUI_SANDBOX_CSP } from '@shared/iuiSandboxShell'

export const HERMES_IUI_SCHEME = 'hermes-iui'
export const HERMES_IUI_SANDBOX_URL = `${HERMES_IUI_SCHEME}://sandbox/frame`
export { buildIuiSandboxShellHtml, IUI_SANDBOX_CSP }

export function isAllowedIuiFrameUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl) return false
  try {
    const parsed = new URL(rawUrl)
    return (
      parsed.protocol === `${HERMES_IUI_SCHEME}:` &&
      parsed.hostname === 'sandbox' &&
      parsed.pathname === '/frame' &&
      !parsed.search &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port
    )
  } catch {
    return false
  }
}

let schemeRegistered = false
let protocolRegistered = false

export function registerIuiSandboxScheme(): void {
  if (schemeRegistered) return
  if (typeof protocol?.registerSchemesAsPrivileged !== 'function') return
  schemeRegistered = true
  protocol.registerSchemesAsPrivileged([
    {
      scheme: HERMES_IUI_SCHEME,
      privileges: {
        standard: true,
        secure: true
      }
    }
  ])
}

export function registerIuiSandboxProtocol(): void {
  if (protocolRegistered) return
  if (typeof protocol?.handle !== 'function') return
  protocolRegistered = true
  const shellHtml = buildIuiSandboxShellHtml()
  protocol.handle(HERMES_IUI_SCHEME, (request) => {
    if (!isAllowedIuiFrameUrl(request.url)) {
      return new Response('Not Found', { status: 404 })
    }
    return new Response(shellHtml, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': IUI_SANDBOX_CSP,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store'
      }
    })
  })
}
