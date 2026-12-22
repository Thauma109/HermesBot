import Foundation

/// Security policy and HTML shell generator for the `hermes-iui://` WKWebView sandbox.
/// Mirrors `src/main/iuiSandboxProtocol.ts` with non-persistent storage, strict CSP, and blocked navigation.
public enum IUISandboxPolicy {
    public static let scheme = "hermes-iui"
    public static let sandboxURL = "hermes-iui://sandbox/frame"
    public static let messageHandlerName = "hermesIUI"
    public static let csp =
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"

    /// Strictly allows only `hermes-iui://sandbox/frame` (no query, port, userinfo, or alternate host/path).
    public static func isAllowedFrameURL(_ rawURL: String) -> Bool {
        guard !rawURL.isEmpty,
              let comps = URLComponents(string: rawURL) else {
            return false
        }
        return comps.scheme?.lowercased() == scheme
            && comps.host?.lowercased() == "sandbox"
            && comps.path == "/frame"
            && comps.query == nil
            && comps.user == nil
            && comps.password == nil
            && comps.port == nil
    }

    public static func isAllowedNavigationURL(_ url: URL?) -> Bool {
        guard let url else { return false }
        return isAllowedFrameURL(url.absoluteString)
    }

    /// Strips dangerous external-loading tags (`<script src=...>`, `<iframe>`, `<object>`, `<embed>`)
    /// from untrusted HTML fragments before injecting into the sandboxed WKWebView shell.
    public static func sanitizeHTMLFragment(_ raw: String) -> (styles: String, body: String) {
        var working = raw
        // Extract <style>...</style> blocks
        var extractedStyles: [String] = []
        if let styleRegex = try? NSRegularExpression(pattern: "<style\\b[^>]*>([\\s\\S]*?)</style>", options: [.caseInsensitive]) {
            let matches = styleRegex.matches(in: working, range: NSRange(working.startIndex..., in: working))
            for match in matches.reversed() {
                if let contentRange = Range(match.range(at: 1), in: working) {
                    extractedStyles.insert(String(working[contentRange]), at: 0)
                }
                if let fullRange = Range(match.range, in: working) {
                    working.removeSubrange(fullRange)
                }
            }
        }
        // Remove <script ... src=...>...</script> and nested active embeds
        let blockedPatterns = [
            "<script\\b[^>]*\\bsrc\\s*=[^>]*>[\\s\\S]*?</script>",
            "<iframe\\b[^>]*>[\\s\\S]*?</iframe>",
            "<iframe\\b[^>]*/?>",
            "<object\\b[^>]*>[\\s\\S]*?</object>",
            "<embed\\b[^>]*/?>",
            "<meta\\b[^>]*http-equiv\\s*=\\s*[\"']?refresh[^>]*>"
        ]
        for pattern in blockedPatterns {
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
                working = regex.stringByReplacingMatches(in: working, range: NSRange(working.startIndex..., in: working), withTemplate: "")
            }
        }
        return (extractedStyles.joined(separator: "\n"), working)
    }

    /// Builds the self-contained sandbox shell HTML served exclusively at `hermes-iui://sandbox/frame`.
    public static func buildSandboxShellHTML() -> String {
        """
        <!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta http-equiv="Content-Security-Policy" content="\(csp)" />
        <style id="hermes-iui-base-style">
        *, *::before, *::after { box-sizing: border-box; }
        html, body {
          margin: 0;
          padding: 0;
          background: transparent;
          color: var(--ink, #1c1c1c);
          font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', ui-sans-serif, sans-serif;
          font-size: 13.5px;
          line-height: 1.5;
          -webkit-font-smoothing: antialiased;
        }
        body { padding: 14px; overflow-x: auto; }
        #hermes-iui-root { width: 100%; }
        button, input, select { font: inherit; color: var(--ink, #1c1c1c); }
        button {
          background: var(--sunken, rgba(128,128,128,0.12));
          border: 1px solid var(--line, rgba(128,128,128,0.22));
          border-radius: 8px;
          padding: 5px 10px;
          cursor: pointer;
        }
        input[type="range"] { accent-color: var(--accent, #0a84ff); }
        </style>
        <style id="hermes-iui-user-style"></style>
        </head>
        <body>
        <div id="hermes-iui-root"></div>
        <script>
        (function() {
          var root = document.getElementById('hermes-iui-root');
          var userStyleEl = document.getElementById('hermes-iui-user-style');
          var resizeObserver = null;

          function postNative(payload) {
            try {
              if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(messageHandlerName)) {
                window.webkit.messageHandlers.\(messageHandlerName).postMessage(payload);
              }
            } catch (e) {}
          }

          function postHeight() {
            var h = root ? Math.ceil(Math.max(root.getBoundingClientRect().height, root.scrollHeight)) + 28 : 160;
            postNative({ type: 'resize', height: Math.max(80, Math.min(900, h)) });
          }

          window.hermesUI = {
            sendPrompt: function(text) {
              if (typeof text !== 'string' || !text.trim()) return;
              postNative({ type: 'prompt', text: text.trim().slice(0, 2000) });
            },
            resize: postHeight
          };

          window.__hermesApplyTheme = function(dark, tokens) {
            document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
            if (tokens && typeof tokens === 'object') {
              Object.keys(tokens).forEach(function(k) {
                document.documentElement.style.setProperty(k, tokens[k]);
              });
            }
          };

          window.__hermesRenderPayload = function(data) {
            window.__hermesApplyTheme(Boolean(data.dark), data.tokens);
            if (userStyleEl) userStyleEl.textContent = data.headStyles || '';
            if (!root) return;
            root.innerHTML = typeof data.bodyHtml === 'string' ? data.bodyHtml : '';
            var scripts = Array.prototype.slice.call(root.querySelectorAll('script'));
            scripts.forEach(function(oldScript) {
              if (oldScript.hasAttribute('src')) { oldScript.remove(); return; }
              var next = document.createElement('script');
              next.textContent = oldScript.textContent || '';
              oldScript.replaceWith(next);
            });
            postHeight();
            setTimeout(postHeight, 120);
            if (typeof ResizeObserver !== 'undefined') {
              if (resizeObserver) resizeObserver.disconnect();
              resizeObserver = new ResizeObserver(postHeight);
              resizeObserver.observe(root);
            }
          };

          postNative({ type: 'ready' });
        })();
        </script>
        </body>
        </html>
        """
    }

    public static func themeTokens(isDark: Bool) -> [String: String] {
        if isDark {
            return [
                "--bg": "#1e1e1e",
                "--surface": "#252526",
                "--sunken": "#2d2d30",
                "--ink": "#f3f3f3",
                "--ink-secondary": "#b8b8bc",
                "--ink-muted": "#8e8e93",
                "--line": "rgba(255, 255, 255, 0.14)",
                "--accent": "#0a84ff",
                "--positive": "#30d158",
                "--warning": "#ff9f0a",
                "--danger": "#ff453a"
            ]
        } else {
            return [
                "--bg": "#ffffff",
                "--surface": "#f8f8fa",
                "--sunken": "#efeff2",
                "--ink": "#1c1c1e",
                "--ink-secondary": "#48484a",
                "--ink-muted": "#8e8e93",
                "--line": "rgba(28, 28, 30, 0.12)",
                "--accent": "#007aff",
                "--positive": "#28a745",
                "--warning": "#d97706",
                "--danger": "#dc2626"
            ]
        }
    }
}
