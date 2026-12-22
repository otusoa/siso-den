<script setup>
const props=defineProps({id:String})
const {data,error,refresh}=await useFetch('/api/thought',{query:{id:props.id}})
if(error.value) throw createError({statusCode:error.value.statusCode})
const t=computed(()=>data.value?.thought)
const content=ref(''),message=ref(''),busy=ref(false)
async function post(){
  busy.value=true
  message.value=''
  try {
    await $fetch('/api/comments',{method:'POST',body:{id:t.value.id,content:content.value}})
    content.value=''
    await refresh()
    message.value='投稿しました。'
  } catch(e) {
    message.value=({409:'掲載が更新されました。再読み込みしてください。',429:'10秒ほど待ってから投稿してください。'})[e.statusCode] || '投稿できませんでした。'
  } finally { busy.value=false }
}
const format=ms=>new Date(ms).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})
</script>
<template>
<div v-if="t">
  <div v-if="data.demo" class="note">デモ版 · 試訳とコメントは本番と別に保存されます</div>
  <time>{{id?'過去の思想':'今日の思想'}}　／　{{t.published_at}} 掲載</time>
  <h1>{{t.original}}</h1>
  <a v-if="t.pid" :href="'https://dl.ndl.go.jp/pid/'+t.pid+'/'+t.page" target="_blank" rel="noopener">『{{t.book_title}}』{{t.author}}　{{t.page}}コマ目 ↗</a>
  <span v-else>『{{t.book_title}}』{{t.author}}　{{t.page}}ページ</span>
  <div><small>原典のOCR本文より抜粋。誤認識の可能性があります。</small></div>
  <aside>
    <h2>現代語訳</h2><p>{{t.translation}}</p>
    <details v-if="t.glossary.length" open><summary>用語解説</summary>
      <p v-for="g in t.glossary" :key="g.term"><strong>{{g.term}}</strong>　{{g.meaning}}</p>
    </details>
    <small>現代語訳・用語解説はAIによる試訳です。</small>
  </aside>
  <section>
    <h2>みんなのコメント（{{t.comments.length}}）</h2>
    <p v-if="id">過去の掲載は閲覧のみです。 <NuxtLink to="/archive">一覧へ戻る</NuxtLink></p>
    <form v-else @submit.prevent="post">
      <textarea v-model="content" aria-label="コメント" rows="3" placeholder="感想・解釈・疑問を自由に書く" required />
      <div class="row"><small>{{[...content].length}} / 500文字</small><button :disabled="busy||!content.trim()||[...content].length>500">匿名で投稿</button></div>
      <p role="status">{{message}}</p>
    </form>
  </section>
  <article v-for="c in t.comments" :key="c.id"><small>匿名　{{format(c.created_at)}}</small><p>{{c.content}}</p></article>
</div>
<p v-else>最初の思想を準備中です。</p>
</template>
