import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 4101,
    proxy: { '/api': `http://127.0.0.1:${process.env.KAIZEN_SERVER_PORT ?? 4100}` },
  },
})
