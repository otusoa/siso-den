<script setup lang="ts">
import homeIcon from '@material-symbols/svg-400/outlined/home.svg?url'
import sourcesIcon from '@material-symbols/svg-400/outlined/menu_book.svg?url'

const emit = defineEmits<{ navigate: [] }>()
</script>

<template>
  <nav class="app-navigation grid gap-1" aria-label="メインメニュー">
    <RouterLink to="/" title="ホーム" class="flex items-center gap-3 px-3" @click="emit('navigate')">
      <img :src="homeIcon" alt="" width="20" height="20"><span class="nav-label">ホーム</span>
    </RouterLink>
    <RouterLink to="/sources" title="史料を読む" class="flex items-center gap-3 px-3" @click="emit('navigate')">
      <img :src="sourcesIcon" alt="" width="20" height="20"><span class="nav-label">史料を読む</span>
    </RouterLink>
  </nav>
</template>

<style scoped>
.app-navigation a {
  min-height: 2.75rem;
  border-radius: 0.5rem;
  color: var(--ink);
}
.app-navigation a[aria-current="page"] { background: var(--paper); font-weight: 700; }
</style>
