<script setup lang="ts">
import {
  AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogOverlay, AlertDialogPortal, AlertDialogRoot, AlertDialogTitle,
} from 'reka-ui'

const open = defineModel<boolean>('open', { required: true })

defineProps<{
  title: string
  description: string
  confirmLabel: string
}>()

const emit = defineEmits<{
  confirm: []
  'close-auto-focus': [event: Event]
}>()
</script>

<template>
  <AlertDialogRoot v-model:open="open">
    <AlertDialogPortal>
      <AlertDialogOverlay class="confirm-overlay" />
      <AlertDialogContent class="confirm-dialog" @close-auto-focus="emit('close-auto-focus', $event)">
        <AlertDialogTitle class="confirm-title">{{ title }}</AlertDialogTitle>
        <AlertDialogDescription>{{ description }}</AlertDialogDescription>
        <div class="confirm-actions">
          <AlertDialogCancel type="button">キャンセル</AlertDialogCancel>
          <AlertDialogAction type="button" class="confirm-action" @click="emit('confirm')">{{ confirmLabel }}</AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialogPortal>
  </AlertDialogRoot>
</template>

<style scoped>
.confirm-overlay { position: fixed; inset: 0; z-index: 100; background: rgb(0 0 0 / 35%); }
.confirm-dialog {
  position: fixed;
  z-index: 101;
  inset: 50% auto auto 50%;
  transform: translate(-50%, -50%);
  box-sizing: border-box;
  width: min(28rem, calc(100% - 2rem));
  padding: 1.25rem;
  background: var(--surface);
  color: var(--ink);
  border: 1px solid var(--rule);
  border-radius: 0.75rem;
}
.confirm-title { margin: 0; font-size: 1.125rem; }
.confirm-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.5rem; }
.confirm-actions button { min-height: 2rem; padding: 0.25rem 0.6rem; }
.confirm-action { background: var(--ink); color: var(--surface); }
</style>
