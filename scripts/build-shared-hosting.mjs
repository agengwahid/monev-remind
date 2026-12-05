#!/usr/bin/env node

import { execSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(__dirname, '..')
const distDir = resolve(rootDir, 'dist')
const sharedDistDir = resolve(rootDir, 'dist-shared-hosting')
const sharedSrcDir = resolve(rootDir, 'deploy/shared-hosting')

console.log('🚀 Membangun paket deploy Shared Hosting (cPanel / Apache + PHP)...')

execSync('npm run build', { cwd: rootDir, stdio: 'inherit' })

if (existsSync(sharedDistDir)) {
  rmSync(sharedDistDir, { recursive: true, force: true })
}
mkdirSync(sharedDistDir, { recursive: true })

cpSync(distDir, sharedDistDir, { recursive: true })
cpSync(resolve(sharedSrcDir, '.htaccess'), resolve(sharedDistDir, '.htaccess'))
cpSync(resolve(sharedSrcDir, 'monev-proxy.php'), resolve(sharedDistDir, 'monev-proxy.php'))
cpSync(resolve(sharedSrcDir, 'cron-monev.php'), resolve(sharedDistDir, 'cron-monev.php'))

console.log(`
✅ Paket Shared Hosting siap diunggah!
📁 Lokasi output: ${sharedDistDir}

👉 Cara deploy di cPanel / Shared Hosting:
1. Compress semua isi folder dist-shared-hosting/ (termasuk file tersembunyi .htaccess) menjadi .zip.
2. Upload dan extract ke public_html/ (atau subfolder, misal public_html/monev/).
3. Pastikan SSL (HTTPS) aktif agar PWA berjalan normal.
`)
