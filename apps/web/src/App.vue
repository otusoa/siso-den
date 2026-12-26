<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ofetch } from 'ofetch'
import { healthSchema } from '@siso-den/shared'

const message = ref('API に接続しています。')

onMounted(async () => {
  try {
    healthSchema.parse(await ofetch('/api/health', { retry: 0 }))
    message.value = 'API に接続できました。'
  } catch {
    message.value = 'API に接続できませんでした。'
  }
})
</script>

<template>
  <main>
    <h1>思想往来</h1>
    <p role="status">{{ message }}</p>
  </main>
</template>
