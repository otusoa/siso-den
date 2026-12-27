import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { nitro } from 'nitro/vite'
import { defineConfig } from 'vite'
import VueRouter from 'vue-router/vite'
import UnoCSS from 'unocss/vite'

export default defineConfig({
  plugins: [
    VueRouter({ routesFolder: 'src/pages', dts: false, caseSensitive: false }),
    vue(),
    UnoCSS(),
    nitro({
      preset: 'node-server',
      serverDir: fileURLToPath(new URL('../server/src', import.meta.url)),
    }),
  ],
  server: { strictPort: true },
})
