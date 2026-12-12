import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// The server resolves a relative KAIZEN_DATA against server/, its working directory.
const tokenPath = resolve(fileURLToPath(new URL('../server', import.meta.url)), process.env.KAIZEN_DATA ?? '../data', 'token')

function readToken(): string {
  try {
    return readFileSync(tokenPath, 'utf8')
  } catch {
    return ''
  }
}

function isOwnOrigin(origin: string | undefined, host: string | undefined): boolean {
  return origin === `http://${host}` && /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host ?? '')
}

export default defineConfig({
  plugins: [react()],
  server: {
    port: 4101,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${process.env.KAIZEN_SERVER_PORT ?? 4100}`,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, req) => {
            // The server writes a new token each time it starts, so it is read per request.
            proxyReq.setHeader('x-kaizen-token', readToken())
            if (isOwnOrigin(req.headers.origin, req.headers.host)) proxyReq.removeHeader('origin')
          })
        },
      },
    },
  },
})
