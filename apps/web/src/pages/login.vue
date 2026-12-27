<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { FetchError, ofetch } from 'ofetch'

const route = useRoute()
const router = useRouter()
const username = ref('')
const password = ref('')
const busy = ref(false)
const message = ref('')
const request = new AbortController()

async function signIn() {
  if (busy.value) return
  busy.value = true
  message.value = ''
  try {
    await ofetch('/api/auth/sign-in/username', {
      method: 'POST',
      body: { username: username.value, password: password.value },
      signal: request.signal,
      retry: 0,
    })
    if (request.signal.aborted) return
    // 戻り先は史料閲覧画面のURLに限定する。
    const returnTo = route.query.returnTo
    await router.replace(typeof returnTo === 'string' && /^\/sources(?:[?#]|$)/.test(returnTo) ? returnTo : '/sources')
  } catch (error) {
    if (request.signal.aborted) return
    message.value = error instanceof FetchError && error.status === 429
      ? 'しばらく待ってから、もう一度ログインしてください。'
      : 'ログインできませんでした。ユーザー名とパスワードを確認して、もう一度お試しください。'
  } finally {
    password.value = ''
    busy.value = false
  }
}

onBeforeUnmount(() => request.abort())
</script>

<template>
  <main>
    <h1>ログイン</h1>
    <form class="grid gap-3 max-w-88" @submit.prevent="signIn">
      <label class="grid gap-2">ユーザー名 <input v-model="username" autocomplete="username" required></label>
      <label class="grid gap-2">パスワード <input v-model="password" type="password" autocomplete="current-password" required></label>
      <button type="submit" :disabled="busy">{{ busy ? 'ログイン中…' : 'ログイン' }}</button>
      <p v-if="message" role="alert">{{ message }}</p>
    </form>
  </main>
</template>
