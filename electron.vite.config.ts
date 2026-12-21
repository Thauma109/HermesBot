import { defineConfig } from 'electron-vite'
import type { PluginOption } from 'vite'
import { rendererAlias, rendererPlugins, sharedAlias } from './vite.shared.mts'

function devCspConnectSrcPlugin(): PluginOption {
  return {
    name: 'hermes-dev-csp-connect-src',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(
        "connect-src 'self' data:;",
        "connect-src 'self' data: ws://localhost:* http://localhost:*;"
      )
    }
  }
}

export default defineConfig({
  main: {
    resolve: { alias: sharedAlias }
  },
  preload: {
    resolve: { alias: sharedAlias }
  },
  renderer: {
    resolve: { alias: rendererAlias },
    plugins: [...rendererPlugins(), devCspConnectSrcPlugin()],
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (/[\\/]grokMotionEngine\.js$/.test(id)) return 'grok-motion'
            if (!id.includes('node_modules')) return
            if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'vendor-react'
            if (/[\\/]node_modules[\\/](@radix-ui|lucide-react|clsx|tailwind-merge)[\\/]/.test(id)) return 'vendor-ui'
            if (/[\\/]node_modules[\\/]katex[\\/]/.test(id)) return 'vendor-katex'
            if (/[\\/]node_modules[\\/]zustand[\\/]/.test(id)) return 'vendor-state'
          }
        }
      }
    }
  }
})
