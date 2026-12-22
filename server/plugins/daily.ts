import { demo,store } from '../state'
import { publish } from '../../lib/daily.mjs'
import { day } from '../../lib/store.mjs'

export default defineNitroPlugin(app=>{
  let timer: ReturnType<typeof setTimeout>
  let stopped=false
  async function run(){
    if(stopped) return
    timer=setTimeout(run, Date.parse(day()+'T00:00:00+09:00')+86400000-Date.now()+10)
    try { await publish(store) } catch (error) { console.error('前回の掲載を継続します', error instanceof Error ? error.message : '生成失敗') }
  }
  if(!demo && process.env.OPENAI_API_KEY) void run()
  app.hooks.hook('close',()=>{ stopped=true; clearTimeout(timer); store.close() })
})
