import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      // The local API server owns the Notion token; the browser never sees it.
      '/api': 'http://localhost:8787',
    },
  },
})
