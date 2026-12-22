import { protocol } from 'electron'

export const HERMES_IUI_SCHEME = 'hermes-iui'
export const HERMES_IUI_SANDBOX_URL = `${HERMES_IUI_SCHEME}://sandbox/frame`

export const IUI_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"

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

export function buildIuiSandboxShellHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="${IUI_SANDBOX_CSP}" />
<style id="hermes-iui-base-style">
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--ink, #1c1c1c);
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', ui-sans-serif, sans-serif;
  font-size: 13.5px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
body { padding: 14px; overflow-x: auto; }
#hermes-iui-root { width: 100%; }
button, input, select {
  font: inherit;
  color: var(--ink, #1c1c1c);
}
button {
  background: var(--sunken, #efefef);
  border: 1px solid var(--line, rgba(28, 28, 28, 0.1));
  border-radius: 8px;
  padding: 5px 10px;
  cursor: pointer;
}
button:hover { border-color: var(--line-strong, rgba(28, 28, 28, 0.18)); }
input[type="range"] { accent-color: var(--accent, #1680f3); }
</style>
<style id="hermes-iui-user-style"></style>
</head>
<body>
<div id="hermes-iui-root"></div>
<script>
(function() {
  var FRAME_ID = (window.location.hash || '').replace(/^#/, '');
  var root = document.getElementById('hermes-iui-root');
  var userStyleEl = document.getElementById('hermes-iui-user-style');
  var resizeObserver = null;

  function applyTheme(dark, tokens) {
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    if (tokens && typeof tokens === 'object') {
      Object.keys(tokens).forEach(function(k) {
        document.documentElement.style.setProperty(k, tokens[k]);
      });
    }
  }

  function postHeight() {
    try {
      var h = root
        ? Math.ceil(Math.max(root.getBoundingClientRect().height, root.scrollHeight)) + 28
        : Math.max(
            document.documentElement ? document.documentElement.scrollHeight : 0,
            document.body ? document.body.scrollHeight : 0
          );
      window.parent.postMessage({ type: 'hermes-iui:resize', id: FRAME_ID, height: h }, '*');
    } catch (e) {}
  }

  window.hermesUI = {
    sendPrompt: function(text) {
      if (typeof text !== 'string' || !text.trim()) return;
      try {
        window.parent.postMessage({ type: 'hermes-iui:prompt', id: FRAME_ID, text: text.trim().slice(0, 2000) }, '*');
      } catch (e) {}
    },
    resize: postHeight
  };

  function extractCssText(styleTags) {
    if (!styleTags || typeof styleTags !== 'string') return '';
    return styleTags.replace(/<\\/?style\\b[^>]*>/gi, '');
  }

  function isExecutableScriptType(typeAttr) {
    var t = (typeAttr || '').trim().toLowerCase();
    return !t || t === 'text/javascript' || t === 'application/javascript' || t === 'module';
  }

  function renderPayload(data) {
    applyTheme(Boolean(data.dark), data.tokens);
    if (userStyleEl) {
      userStyleEl.textContent = extractCssText(data.headStyles || '');
    }
    if (!root) return;
    root.innerHTML = typeof data.bodyHtml === 'string' ? data.bodyHtml : '';

    var deferredReady = [];
    var origDocAdd = document.addEventListener.bind(document);
    var origWinAdd = window.addEventListener.bind(window);
    document.addEventListener = function(type, listener, opts) {
      if (type === 'DOMContentLoaded' && typeof listener === 'function') {
        deferredReady.push(listener);
        return;
      }
      return origDocAdd(type, listener, opts);
    };
    window.addEventListener = function(type, listener, opts) {
      if (type === 'load' && typeof listener === 'function') {
        deferredReady.push(listener);
        return;
      }
      return origWinAdd(type, listener, opts);
    };

    try {
      var scripts = Array.prototype.slice.call(root.querySelectorAll('script'));
      scripts.forEach(function(oldScript) {
        if (oldScript.hasAttribute('src')) {
          oldScript.remove();
          return;
        }
        var typeAttr = oldScript.getAttribute('type');
        if (!isExecutableScriptType(typeAttr)) return;
        var nextScript = document.createElement('script');
        if (typeAttr) nextScript.setAttribute('type', typeAttr);
        nextScript.textContent = oldScript.textContent || '';
        oldScript.replaceWith(nextScript);
      });
    } finally {
      document.addEventListener = origDocAdd;
      window.addEventListener = origWinAdd;
    }

    deferredReady.forEach(function(fn) {
      try { fn(new Event('DOMContentLoaded')); } catch (e) {}
    });

    postHeight();
    setTimeout(postHeight, 120);
    if (typeof ResizeObserver !== 'undefined') {
      if (resizeObserver) resizeObserver.disconnect();
      resizeObserver = new ResizeObserver(postHeight);
      resizeObserver.observe(root);
    }
  }

  window.addEventListener('message', function(ev) {
    if (ev.source !== window.parent) return;
    var data = ev && ev.data;
    if (!data || data.id !== FRAME_ID) return;
    if (data.type === 'hermes-iui:theme') {
      applyTheme(Boolean(data.dark), data.tokens);
    } else if (data.type === 'hermes-iui:render') {
      renderPayload(data);
    }
  });

  try {
    window.parent.postMessage({ type: 'hermes-iui:ready', id: FRAME_ID }, '*');
  } catch (e) {}
})();
</script>
</body>
</html>`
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
