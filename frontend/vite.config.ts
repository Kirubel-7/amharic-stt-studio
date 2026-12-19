import { defineConfig, type ProxyOptions } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Check the TCP peer on every proxy route, before URL rewriting.
const localApi: ProxyOptions = {
  target: 'http://127.0.0.1:8000',
  rewrite: path => path.replace(/^\/api/, ''),
  bypass(req) {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) return false
  },
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      '/api/providers': localApi,
      '/api/projects': localApi,
      '/api/health': { ...localApi, rewrite: () => '/health' },
      '/api/media': localApi,
      '/api/transcriptions': localApi,
    },
  },
})
