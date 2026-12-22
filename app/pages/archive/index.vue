<script setup>
const {data,error}=await useFetch('/api/archive')
</script>
<template><div>
<h1>過去の思想</h1>
<p v-if="error">読み込めませんでした。</p>
<p v-else-if="!data?.length">過去の掲載はまだありません。</p>
<article v-for="t in data" :key="t.id"><NuxtLink :to="'/archive/'+t.id">
<div class="row"><time>{{t.published_at}}</time><small>『{{t.book_title}}』 ↗</small></div>
<p>{{t.translation}}</p></NuxtLink></article>
</div></template>
