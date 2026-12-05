import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { VitePWA } from 'vite-plugin-pwa'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  base: process.env.VERCEL ? '/' : './',
  clearScreen: false,
  plugins: [
    vue(),
    VitePWA({
      registerType: 'autoUpdate',
      manifestFilename: 'manifest.webmanifest',
      includeAssets: [
        'app-logo.png',
        'pwa-192x192.png',
        'pwa-512x512.png',
        'pwa-maskable-512x512.png',
        'sounds/reminder.mp3'
      ],
      manifest: {
        id: './',
        name: 'MagangHub Auto-Reminder • Kemnaker RI',
        short_name: 'MagangHub Reminder',
        description: 'Pengingat dan Auto-Isi Monev Harian MagangHub Kemnaker RI',
        theme_color: '#0267FF',
        background_color: '#f8f9ff',
        display: 'standalone',
        orientation: 'portrait',
        start_url: './',
        scope: './',
        icons: [
          {
            src: 'pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: 'pwa-maskable-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          }
        ]
      },
      workbox: {
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2,woff,mp3}'],
        navigateFallbackDenylist: [/^\/api\//, /^\/monev-api\//, /\.php$/]
      }
    })
  ],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
    proxy: {
      '/monev-api': {
        target: 'https://monev-api.maganghub.kemnaker.go.id',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/monev-api/, '/api/v1'),
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            proxyReq.setHeader('Origin', 'https://monev.maganghub.kemnaker.go.id')
            proxyReq.setHeader('Referer', 'https://monev.maganghub.kemnaker.go.id/')
          })
        }
      }
    }
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  }
})
