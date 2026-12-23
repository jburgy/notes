import { defineConfig } from 'vite'

export default defineConfig({
  base: '/notes/',
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm'],
  },
})
