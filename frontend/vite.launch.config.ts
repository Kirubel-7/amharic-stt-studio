import { defineConfig, type ProxyOptions } from 'vite'
import base from './vite.config'

// Keep the running manual dev server's configuration and optimizer cache independent.
const target = process.env.STT_PROXY_TARGET ?? 'http://127.0.0.1:8000'
const proxy: Record<string, ProxyOptions> = {}
for (const [route, rule] of Object.entries(base.server?.proxy ?? {})) {
  proxy[route] = { ...(typeof rule === 'string' ? {} : rule), target }
}

export default defineConfig({
  ...base,
  cacheDir: 'node_modules/.vite-studio',
  server: { ...base.server, strictPort: true, proxy },
})
