import { describe, expect, it } from 'vitest'
import {
  buildIuiSandboxShellHtml,
  HERMES_IUI_SANDBOX_URL,
  isAllowedIuiFrameUrl,
  IUI_SANDBOX_CSP
} from './iuiSandboxProtocol'

describe('iuiSandboxProtocol', () => {
  it('only allows exact hermes-iui://sandbox/frame URLs (with optional hash)', () => {
    expect(isAllowedIuiFrameUrl(HERMES_IUI_SANDBOX_URL)).toBe(true)
    expect(isAllowedIuiFrameUrl(`${HERMES_IUI_SANDBOX_URL}#iui-r1`)).toBe(true)

    expect(isAllowedIuiFrameUrl('')).toBe(false)
    expect(isAllowedIuiFrameUrl(undefined)).toBe(false)
    expect(isAllowedIuiFrameUrl('hermes-iui://sandbox/frame?x=1')).toBe(false)
    expect(isAllowedIuiFrameUrl('hermes-iui://sandbox/other')).toBe(false)
    expect(isAllowedIuiFrameUrl('hermes-iui://evil/frame')).toBe(false)
    expect(isAllowedIuiFrameUrl('hermes-iui://user:pass@sandbox/frame')).toBe(false)
    expect(isAllowedIuiFrameUrl('https://example.com/frame')).toBe(false)
    expect(isAllowedIuiFrameUrl('file:///etc/passwd')).toBe(false)
    expect(isAllowedIuiFrameUrl('javascript:alert(1)')).toBe(false)
  })

  it('builds a strict-CSP sandbox shell supporting live DOM morph patches and inline script execution', () => {
    const html = buildIuiSandboxShellHtml()
    expect(html).toContain(IUI_SANDBOX_CSP)
    expect(html).toContain("default-src 'none'")
    expect(html).toContain("connect-src 'none'")
    expect(html).toContain('hermes-iui:ready')
    expect(html).toContain('hermes-iui:stream-patch')
    expect(html).toContain('hermes-iui:render')
    expect(html).toContain('hermes-iui:theme')
    expect(html).toContain('hermes-iui:resize')
    expect(html).toContain('morphChildren')
    expect(html).toContain('morphAttributes')
    expect(html).not.toContain('root.innerHTML = bodyHtml')
    expect(html).toContain("oldScript.hasAttribute('src')")
    expect(html).toContain('window.hermesUI')

    const customShell = buildIuiSandboxShellHtml({
      frameId: 'iui-custom',
      dark: true,
      tokens: { '--accent': '#4d9bff' }
    })
    expect(customShell).toContain('"iui-custom"')
    expect(customShell).toContain('color-scheme:dark')
    expect(customShell).toContain('--accent:#4d9bff')
  })
})
