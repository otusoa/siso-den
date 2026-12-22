import {store} from '../state'
const cooldown=new Map<string,number>()
export default defineEventHandler(async event=>{
  if(getHeader(event,'content-type')?.split(';')[0]!=='application/json') throw createError({statusCode:415})
  const length=getHeader(event,'content-length')
  if (!length) throw createError({statusCode:411})
  if (Number(length)>8192) throw createError({statusCode:413})
  const body=await readBody(event)
  const ip=getRequestIP(event) || 'unknown'
  const now=Date.now()
  for(const [key,end] of cooldown) if(end<=now) cooldown.delete(key)
  if(cooldown.has(ip)) throw createError({statusCode:429})
  const statusCode=store.comment(body?.id,body?.content)
  if(statusCode!==201) throw createError({statusCode})
  cooldown.set(ip,now+10000)
  setResponseStatus(event,201)
  return {ok:true}
})

