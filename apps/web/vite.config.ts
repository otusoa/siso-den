import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { nitro } from 'nitro/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    vue(),
    nitro({
      preset: 'node-server',
      serverDir: fileURLToPath(new URL('../server/src', import.meta.url)),
    }),
  ],
  server: { strictPort: true },
})
