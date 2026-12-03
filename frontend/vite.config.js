import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { pwa } from './build/pwa.js'

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')

  // Base path:
  //   - GitHub Pages subpath (default in GitHub Actions CI): '/global-real-time-flight-tracker/'
  //   - Localhost / custom root domains:                       '/'
  const base = env.VITE_BASE_PATH || (process.env.GITHUB_ACTIONS === 'true' ? '/global-real-time-flight-tracker/' : '/')

  return {
    plugins: [react(), pwa()],
    base,
    build: {
      outDir: 'dist',
      assetsDir: 'assets',
      // Mapbox GL JS WebGL engine is ~1.5 MB minified; split into its own cacheable vendor chunk
      chunkSizeWarningLimit: 1800,
      rollupOptions: {
        output: {
          manualChunks: {
            mapbox: ['mapbox-gl'],
            vendor: ['react', 'react-dom'],
          },
        },
      },
    },
    server: {
      proxy: {
        '/api': {
          target: 'http://localhost:3001',
          changeOrigin: true,
        },
      },
    },
  }
})
