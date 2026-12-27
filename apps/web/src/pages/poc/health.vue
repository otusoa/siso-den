<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { ofetch } from 'ofetch'
import { healthSchema } from '@siso-den/shared'

const message = ref('API に接続しています。')
const pending = ref(true)
const request = new AbortController()
onBeforeUnmount(() => request.abort())

onMounted(async () => {
  try {
    healthSchema.parse(await ofetch('/api/health', { retry: 0, signal: request.signal }))
    message.value = 'API に接続できました。'
  } catch {
    message.value = request.signal.aborted ? '接続確認を取り消しました。' : 'API に接続できませんでした。'
  } finally {
    pending.value = false
  }
})
</script>

<template>
  <main>
    <h1>API 接続確認</h1>
    <p role="status">{{ message }}</p>
    <button v-if="pending" type="button" @click="request.abort()">取り消す</button>
  </main>
</template>
