import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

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

// Vite's dev server inlines @vitejs/plugin-react's refresh preamble in index.html, with the base `/`.
const preamble = createHash('sha256').update(react.preambleCode.replace('__BASE__', '/')).digest('base64')

const GITHUB_IMAGES = 'https://*.githubusercontent.com https://github.com/user-attachments/assets/ https://github-production-user-asset-6210df.s3.amazonaws.com'

function policy({ dev }: { dev: boolean }): string {
  return [
    "default-src 'self'",
    // Shiki in @pierre/diffs compiles WebAssembly.
    `script-src 'self' 'wasm-unsafe-eval'${dev ? ` 'sha256-${preamble}'` : ''}`,
    // @pierre/diffs and @pierre/trees add <style> elements and style attributes with no nonce, and Vite's dev server injects CSS as <style>.
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' ${GITHUB_IMAGES}`,
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}

function contentSecurityPolicy(): Plugin {
  return {
    name: 'kaizen:content-security-policy',
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        res.setHeader('Content-Security-Policy', policy({ dev: true }))
        next()
      })
    },
    configurePreviewServer(server) {
      server.middlewares.use((_req, res, next) => {
        res.setHeader('Content-Security-Policy', policy({ dev: false }))
        next()
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), contentSecurityPolicy()],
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
