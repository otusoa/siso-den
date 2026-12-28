<script setup lang="ts">
import { computed, ref } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { FetchError, ofetch } from 'ofetch'
import { apiErrorSchema, MAX_ORIGINAL_BYTES, originalFileDtoSchema, sourceDtoSchema } from '@siso-den/shared'
import type { SourceDto } from '@siso-den/shared'

const props = defineProps<{ source?: SourceDto; version?: number }>()
const emit = defineEmits<{ complete: [source: SourceDto, version: number] }>()
const fields = [
  { key: 'author', label: '著者・編者' },
  { key: 'period', label: '成立年代' },
  { key: 'provenance', label: '出典・所蔵機関' },
  { key: 'description', label: '説明・備考' },
] as const
const title = ref('')
const bibliography = ref({ author: '', period: '', provenance: '', description: '' })
const file = ref<File>()
const created = ref<SourceDto>()
const target = computed(() => props.source ?? created.value)
const phase = ref<'registration' | 'upload'>()
const confirming = ref(false)
const message = ref('')
let registrationKey: string | undefined

onBeforeRouteLeave(() => !phase.value)
onBeforeRouteUpdate(() => !phase.value)

function selectFile(event: Event) {
  file.value = (event.target as HTMLInputElement).files?.[0]
  message.value = ''
}

function review() {
  if (phase.value) return
  message.value = ''
  if (!target.value && !title.value.trim()) {
    message.value = '史料名を入力してください。'
  } else if (!file.value || file.value.size === 0 ||
    (file.value.type !== 'application/pdf' && (file.value.type || !/\.pdf$/i.test(file.value.name)))) {
    message.value = 'PDFファイルを選択してください。'
  } else if (file.value.size > MAX_ORIGINAL_BYTES) {
    message.value = '512 MiB以下のPDFを選択してください。'
  } else {
    confirming.value = true
  }
}

async function submit() {
  if (phase.value || !file.value) return
  message.value = ''
  let source = target.value
  try {
    if (!source) {
      phase.value = 'registration'
      registrationKey ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
      const initialMetadata = Object.fromEntries(Object.entries(bibliography.value)
        .map(([key, value]) => [key, value.trim()]).filter(([, value]) => value))
      source = sourceDtoSchema.parse(await ofetch('/api/sources', {
        method: 'POST', retry: 0, headers: { 'Idempotency-Key': registrationKey },
        body: { title: title.value.trim(), visibility: 'researcher', initialMetadata },
      }))
      created.value = source
    }
    phase.value = 'upload'
    const version = props.version ?? source.currentVersion
    const form = new FormData()
    form.set('version', String(version))
    form.set('format', 'pdf')
    form.set('file', file.value.type ? file.value : new File([file.value], file.value.name, { type: 'application/pdf' }))
    try {
      originalFileDtoSchema.parse(await ofetch(`/api/sources/${source.id}/originals`, { method: 'POST', body: form, retry: 0 }))
    } catch (cause) {
      const body = cause instanceof FetchError && apiErrorSchema.safeParse(cause.data)
      if (!(cause instanceof FetchError && cause.status === 409 && body && body.success && body.data.error.code === 'duplicate')) throw cause
    }
    phase.value = undefined
    emit('complete', source, version)
  } catch (cause) {
    const body = cause instanceof FetchError && apiErrorSchema.safeParse(cause.data)
    message.value = body && body.success ? body.data.error.message : cause instanceof FetchError && cause.status === 413
      ? 'サーバーのアップロード上限を超えました。'
      : '保存結果を確認できませんでした。同じ内容で再試行できます。'
  } finally {
    phase.value = undefined
  }
}
</script>

<template>
  <section class="grid gap-3 max-w-120">
    <h2 v-if="source">原典PDFを追加</h2>
    <p v-if="created">「{{ created.title }}」を登録しました。続けて原典PDFを保存できます。</p>
    <form v-if="!confirming" class="grid gap-3" @submit.prevent="review">
      <template v-if="!target">
        <label class="grid gap-1">史料名（必須）
          <input v-model="title" required maxlength="200">
        </label>
        <label v-for="field in fields" :key="field.key" class="grid gap-1">{{ field.label }}（任意）
          <textarea v-if="field.key === 'description'" v-model="bibliography.description" rows="3" />
          <input v-else v-model="bibliography[field.key]">
        </label>
        <p>閲覧範囲は研究者・オーナーです。</p>
      </template>
      <label class="grid gap-1">原典PDF（512 MiB以下）
        <input type="file" accept="application/pdf,.pdf" @change="selectFile">
      </label>
      <p v-if="file">{{ file.name }}</p>
      <button type="submit">入力内容を確認</button>
    </form>
    <template v-else>
      <dl class="grid gap-1">
        <dt>史料名</dt><dd>{{ target?.title ?? title }}</dd>
        <template v-if="!target">
          <template v-for="field in fields" :key="field.key">
            <dt v-if="bibliography[field.key].trim()">{{ field.label }}</dt>
            <dd v-if="bibliography[field.key].trim()">{{ bibliography[field.key] }}</dd>
          </template>
        </template>
        <dt>原典PDF</dt><dd>{{ file?.name }}</dd>
      </dl>
      <p v-if="phase" role="status">{{ phase === 'registration' ? '史料を登録しています…' : 'PDFを検証して保存しています…' }}</p>
      <div class="flex flex-wrap gap-2">
        <button type="button" :disabled="!!phase" @click="submit">{{ message ? '再試行' : target ? 'PDFを保存' : '史料を登録してPDFを保存' }}</button>
        <button v-if="!registrationKey || target" type="button" :disabled="!!phase" @click="confirming = false; message = ''">入力に戻る</button>
      </div>
    </template>
    <p v-if="message" role="alert">{{ message }}</p>
  </section>
</template>
