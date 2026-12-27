<script setup lang="ts">
import { ref } from 'vue'
import AppNavigation from './components/layout/AppNavigation.vue'
import MobileNavigation from './components/layout/MobileNavigation.vue'

const collapsed = ref(false)
</script>

<template>
  <div class="app-shell" :class="{ collapsed }">
    <a class="skip-link" href="#main-content">本文へ移動</a>
    <MobileNavigation />
    <aside class="sidebar p-4">
      <div class="sidebar-heading flex items-center justify-between flex-wrap gap-2">
        <span v-if="!collapsed">思想往来</span>
        <button type="button" :aria-expanded="!collapsed" aria-controls="main-menu" @click="collapsed = !collapsed">
          {{ collapsed ? '開く' : '折りたたむ' }}
        </button>
      </div>
      <AppNavigation id="main-menu" class="mt-4" />
    </aside>
    <div id="main-content" class="main-content" tabindex="-1"><RouterView /></div>
  </div>
</template>

<style>
:root {
  color-scheme: light;
  --paper: #faf8f2;
  --surface: #fff;
  --ink: #302d29;
  --accent: #795c43;
  --rule: #e9e3d8;
  --control-border: #8b7766;
  --warning: #963e32;
  --ui-font: "Hiragino Kaku Gothic ProN", "Yu Gothic", Meiryo, sans-serif;
  --reading-font: "Hiragino Mincho ProN", "Yu Mincho", "MS PMincho", serif;
  color: var(--ink);
  background: var(--paper);
  font-family: var(--ui-font);
  line-height: 1.6;
}

body { margin: 0; }
a { color: var(--accent); }
button, input { font: inherit; }
button, input:not([type="checkbox"]) {
  box-sizing: border-box;
  min-height: 2.75rem;
  padding: 0.35rem 0.75rem;
  border: 1px solid var(--control-border);
  border-radius: 0.5rem;
  background: var(--surface);
  color: var(--ink);
}
button { cursor: pointer; }
button:disabled { cursor: default; opacity: 0.65; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
[role="alert"] { color: var(--warning); }
main { padding: clamp(1rem, 4vw, 3rem); }

.app-shell { display: grid; grid-template-columns: 15rem minmax(0, 1fr); min-height: 100vh; }
.app-shell.collapsed { grid-template-columns: 5.5rem minmax(0, 1fr); }
.sidebar { border-inline-end: 1px solid var(--rule); background: var(--surface); }
.sidebar-heading { font-weight: 700; }
.skip-link {
  position: absolute;
  inset: 0 auto auto 0;
  background: var(--surface);
  padding: 0.5rem;
  z-index: 2;
  transform: translateY(-120%);
}
.skip-link:focus { transform: none; }

@media (min-width: 48rem) {
  .collapsed .nav-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .collapsed .sidebar nav a { justify-content: center; }
}
@media (max-width: 47.999rem) {
  .app-shell, .app-shell.collapsed { display: block; }
  .sidebar { display: none; }
}
</style>
