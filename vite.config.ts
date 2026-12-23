import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
export default defineConfig({
  plugins: [react(), tailwindcss()], base: './',
  server: { port: 5190, strictPort: true, proxy: { '/api': 'http://127.0.0.1:4600' } }, worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 700 },
  test: { environment: 'node', pool: 'threads', poolOptions: { threads: { maxThreads: 3, minThreads: 1 } }, include: ['tests/**/*.test.ts'] },
})
