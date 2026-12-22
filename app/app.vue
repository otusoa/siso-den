<template>
  <header><NuxtLink class="brand" to="/"><b>往</b> 思想往来</NuxtLink>
    <nav><NuxtLink to="/">今日の思想</NuxtLink><NuxtLink to="/archive">過去の思想</NuxtLink></nav>
  </header>
  <main><NuxtPage :page-key="route=>route.path" /></main>
  <footer>思想往来　／　時代を超えて、思想が行き交う。</footer>
</template>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f8f6ee;color:#203b38;font:17px/2 'Yu Mincho','Hiragino Mincho ProN',serif}
header,nav,.row,.brand{display:flex;align-items:center;justify-content:space-between;gap:22px}
header{max-width:1060px;margin:auto;padding:24px;border-bottom:1px solid #d6d6c9}
a{color:inherit;text-decoration:none}
.brand{font-size:23px;font-weight:bold;letter-spacing:.14em;gap:12px}
b{background:#ae4935;color:white;line-height:36px;width:36px;text-align:center;border-radius:3px;transform:rotate(-4deg)}
nav,small,footer,button,.note,time{font:14px/1.8 system-ui,sans-serif;color:#586962}
nav .router-link-exact-active,a:hover,time,.note{color:#a64330}
nav .router-link-exact-active{border-bottom:2px solid}
main{max-width:750px;margin:54px auto;padding:0 24px;min-height:65vh}
h1{font-size:clamp(24px,4vw,34px);line-height:1.85;letter-spacing:.06em;font-weight:500;margin:20px 0}
h2{font-size:19px;letter-spacing:.08em;margin:0 0 12px}
section,article,footer{border-top:1px solid #d6d6c9;padding:26px 0}
section{margin-top:32px}
aside{padding:22px 28px;background:#edece1;border-left:3px solid #426961;margin:28px 0}
p{margin:6px 0;white-space:pre-wrap;overflow-wrap:anywhere}
summary{cursor:pointer;font-weight:bold}
textarea{width:100%;resize:vertical;padding:14px;border:1px solid #bbbeb2;background:#fffdf7;font:16px/1.7 system-ui;border-radius:5px}
button{background:#204840;color:white;border:none;border-radius:4px;cursor:pointer;padding:10px 22px}
button:disabled{opacity:.55}
footer{text-align:center;font-size:12px}
@media(max-width:550px){header{padding:16px;gap:8px}.brand{font-size:18px;gap:6px}nav{font-size:12px;gap:12px}main{margin:32px auto;padding:0 18px}}
</style>
