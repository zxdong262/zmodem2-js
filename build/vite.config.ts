import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: 'src/client',
  plugins: [react()],
  server: {
    port: 3001,
    proxy: {
      '/ws': {
        target: 'ws://localhost:8080',
        ws: true
      },
      '/terminal': {
        target: 'ws://localhost:8081',
        ws: true
      }
    }
  },
  build: {
    outDir: '../../dist/client',
    emptyOutDir: true
  }
})
