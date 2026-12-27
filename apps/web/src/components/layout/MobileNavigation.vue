<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { DialogClose, DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle, DialogTrigger } from 'reka-ui'
import AppNavigation from './AppNavigation.vue'

const open = ref(false)
const route = useRoute()
let desktop: MediaQueryList | undefined

function closeOnDesktop(event: MediaQueryListEvent) {
  if (event.matches) open.value = false
}

watch(() => route.fullPath, () => { open.value = false })
onMounted(() => {
  desktop = window.matchMedia('(min-width: 48rem)')
  desktop.addEventListener('change', closeOnDesktop)
})
onBeforeUnmount(() => desktop?.removeEventListener('change', closeOnDesktop))
</script>

<template>
  <header class="mobile-header flex items-center justify-between flex-wrap gap-2 px-4 py-3">
    <span>思想往来</span>
    <DialogRoot v-model:open="open">
      <DialogTrigger>メニューを開く</DialogTrigger>
      <DialogPortal>
        <DialogOverlay class="menu-overlay fixed inset-0" />
        <DialogContent class="menu-drawer fixed inset-y-0 left-0 overflow-y-auto p-4" :aria-describedby="undefined">
          <div class="flex items-center justify-between flex-wrap gap-2 mb-4">
            <DialogTitle class="m-0">メニュー</DialogTitle>
            <DialogClose>閉じる</DialogClose>
          </div>
          <AppNavigation @navigate="open = false" />
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  </header>
</template>

<style scoped>
.mobile-header {
  background: var(--surface);
  border-bottom: 1px solid var(--rule);
  font-weight: 700;
}
.menu-overlay { background: rgb(48 45 41 / 48%); z-index: 3; }
.menu-drawer {
  box-sizing: border-box;
  width: min(19rem, 90vw);
  background: var(--surface);
  z-index: 4;
}
@media (min-width: 48rem) {
  .mobile-header { display: none; }
}
</style>
