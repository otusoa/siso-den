import {demo,store} from '../state'
export default defineEventHandler(event=>{
  const {id}=getQuery(event)
  if(id!==undefined && (typeof id!=='string'|| !/^[1-9]\d{0,14}$/.test(id))) throw createError({statusCode:400})
  const thought=store.read(id ? Number(id):null)
  if(id && (!thought || thought.id===store.read()?.id)) throw createError({statusCode:404})
  return {thought,demo}
})
