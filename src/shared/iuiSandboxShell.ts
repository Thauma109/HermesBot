export const IUI_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"

export interface IuiSandboxShellOptions {
  frameId?: string
  dark?: boolean
  tokens?: Record<string, string>
}

/**
 * Builds the strict-CSP sandbox shell HTML used by both the Electron `hermes-iui://`
 * protocol iframe and the browser-mode streaming `srcDoc` fallback.
 *
 * Supports:
 * - `hermes-iui:stream-patch`: flicker-free in-place DOM morphing + live style updates
 *   while HTML is streaming (never executes `<script>` tags, keeping the global JS scope clean).
 * - `hermes-iui:render`: final activation once the fence closes; runs inline `<script>` tags
 *   in-place on the already-clean window without reloading the iframe.
 * - `hermes-iui:theme`: live light/dark CSS variable updates without losing state.
 */
export function buildIuiSandboxShellHtml(options?: IuiSandboxShellOptions): string {
  const dark = Boolean(options?.dark)
  const varCss = options?.tokens
    ? Object.entries(options.tokens)
        .map(([k, v]) => `${k}:${v}`)
        .join(';')
    : ''
  const htmlColorSchemeAttr = options?.dark !== undefined ? ` style="color-scheme:${dark ? 'dark' : 'light'}"` : ''
  const rootVarRule = varCss ? `:root { ${varCss}; }\n` : ''
  const frameIdExpr = options?.frameId
    ? JSON.stringify(options.frameId)
    : "(window.location.hash || '').replace(/^#/, '')"

  return `<!doctype html>
<html lang="en"${htmlColorSchemeAttr}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="${IUI_SANDBOX_CSP}" />
<style id="hermes-iui-base-style">
${rootVarRule}*, *::before, *::after { box-sizing: border-box; }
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
  var FRAME_ID = ${frameIdExpr};
  var root = document.getElementById('hermes-iui-root');
  var userStyleEl = document.getElementById('hermes-iui-user-style');
  var resizeObserver = null;
  var lastUserCss = null;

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

  function ensureResizeObserver() {
    if (typeof ResizeObserver === 'undefined' || !root || resizeObserver) return;
    resizeObserver = new ResizeObserver(postHeight);
    resizeObserver.observe(root);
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

  function applyUserStyles(headStyles) {
    if (!userStyleEl) return;
    var nextCss = extractCssText(headStyles || '');
    if (nextCss !== lastUserCss) {
      lastUserCss = nextCss;
      userStyleEl.textContent = nextCss;
    }
  }

  function isExecutableScriptType(typeAttr) {
    var t = (typeAttr || '').trim().toLowerCase();
    return !t || t === 'text/javascript' || t === 'application/javascript' || t === 'module';
  }

  function morphAttributes(targetEl, sourceEl) {
    var srcAttrs = sourceEl.attributes;
    var dstAttrs = targetEl.attributes;
    var i;
    for (i = dstAttrs.length - 1; i >= 0; i--) {
      var oldName = dstAttrs[i].name;
      if (!sourceEl.hasAttribute(oldName)) {
        targetEl.removeAttribute(oldName);
      }
    }
    for (i = 0; i < srcAttrs.length; i++) {
      var attr = srcAttrs[i];
      if (targetEl.getAttribute(attr.name) !== attr.value) {
        targetEl.setAttribute(attr.name, attr.value);
      }
    }
    if (targetEl !== document.activeElement) {
      var tag = targetEl.tagName;
      if (tag === 'INPUT') {
        if (targetEl.value !== sourceEl.value) targetEl.value = sourceEl.value;
        if (targetEl.checked !== sourceEl.checked) targetEl.checked = sourceEl.checked;
      } else if (tag === 'TEXTAREA' || tag === 'SELECT') {
        if (targetEl.value !== sourceEl.value) targetEl.value = sourceEl.value;
      }
    }
  }

  function morphChildren(targetParent, sourceParent) {
    var nextNodes = Array.prototype.slice.call(sourceParent.childNodes);
    var i;
    for (i = 0; i < nextNodes.length; i++) {
      var nextNode = nextNodes[i];
      var curNode = targetParent.childNodes[i];
      if (!curNode) {
        targetParent.appendChild(nextNode);
      } else if (
        curNode.nodeType === 1 &&
        nextNode.nodeType === 1 &&
        curNode.nodeName === nextNode.nodeName &&
        curNode.namespaceURI === nextNode.namespaceURI
      ) {
        morphAttributes(curNode, nextNode);
        morphChildren(curNode, nextNode);
      } else if (
        (curNode.nodeType === 3 || curNode.nodeType === 8) &&
        curNode.nodeType === nextNode.nodeType
      ) {
        if (curNode.nodeValue !== nextNode.nodeValue) {
          curNode.nodeValue = nextNode.nodeValue;
        }
      } else {
        targetParent.replaceChild(nextNode, curNode);
      }
    }
    while (targetParent.childNodes.length > nextNodes.length) {
      targetParent.removeChild(targetParent.lastChild);
    }
  }

  function parseHtmlToFragment(html) {
    var tpl = document.createElement('template');
    tpl.innerHTML = typeof html === 'string' ? html : '';
    return tpl.content;
  }

  function patchPayload(data) {
    applyTheme(Boolean(data.dark), data.tokens);
    applyUserStyles(data.headStyles);
    if (!root) return;
    var fragment = parseHtmlToFragment(data.bodyHtml);
    var scripts = Array.prototype.slice.call(fragment.querySelectorAll('script'));
    scripts.forEach(function(s) { s.remove(); });
    morphChildren(root, fragment);
    ensureResizeObserver();
    postHeight();
  }

  function renderPayload(data) {
    applyTheme(Boolean(data.dark), data.tokens);
    applyUserStyles(data.headStyles);
    if (!root) return;

    var bodyHtml = typeof data.bodyHtml === 'string' ? data.bodyHtml : '';
    var fragment = parseHtmlToFragment(bodyHtml);
    var fragmentScripts = Array.prototype.slice.call(fragment.querySelectorAll('script'));
    var hasExecutableScript = fragmentScripts.some(function(s) {
      return !s.hasAttribute('src') && isExecutableScriptType(s.getAttribute('type'));
    });

    if (!hasExecutableScript) {
      fragmentScripts.forEach(function(s) {
        if (s.hasAttribute('src')) s.remove();
      });
      morphChildren(root, fragment);
      ensureResizeObserver();
      postHeight();
      setTimeout(postHeight, 120);
      return;
    }

    root.innerHTML = bodyHtml;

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

    ensureResizeObserver();
    postHeight();
    setTimeout(postHeight, 120);
  }

  window.addEventListener('message', function(ev) {
    if (ev.source !== window.parent) return;
    var data = ev && ev.data;
    if (!data || data.id !== FRAME_ID) return;
    if (data.type === 'hermes-iui:theme') {
      applyTheme(Boolean(data.dark), data.tokens);
    } else if (data.type === 'hermes-iui:stream-patch') {
      patchPayload(data);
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
