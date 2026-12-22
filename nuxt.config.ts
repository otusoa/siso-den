export default defineNuxtConfig({
  compatibilityDate: '2026-12-01',
  nitro: { externals: { inline: [/[/\\]lib[/\\](store|daily)\.mjs$/] } },
  devtools: { enabled: false },
  app: { head: { htmlAttrs: { lang: 'ja' }, title: '思想往来 ｜ 時代を超えて、思想が行き交う。' } }
})

