import {test} from 'node:test'
import assert from 'node:assert/strict'
import {openStore,day} from './store.mjs'
import {publish,source} from './daily.mjs'

test('JST 0時に日付が変わる',()=>{
  assert.equal(day(Date.parse('2026-12-20T15:00:00Z')),'2026-12-21')
})
test('失敗後も投稿可能、成功後は過去分を保護し二重掲載を防ぐ',async()=>{
  const store=openStore(':memory:')
  const original='あ'.repeat(30)
  const meta={author:'著者',book_title:'書名',pid:'1',page:1}
  const result={original,translation:'試訳',glossary:[]}
  store.save({...result,...meta,original:'昨日'},'2000-01-01')
  let n=0
  const load=async()=>({...meta,text:original})
  await assert.rejects(publish(store,{load,generate:async()=>{ n++;return {...result,original:'い'.repeat(30)} }}))
  assert.equal(n,3)
  assert.equal(store.comment(1,' '),400)
  assert.equal(store.comment(1,'字'.repeat(501)),400)
  assert.equal(store.comment(1,'感想'),201)
  assert.ok(await publish(store,{load,generate:async()=>result}))
  assert.equal(await publish(store,{load,generate:async()=>result}),false)
  assert.equal(store.comment(1,'感想'),409)
  assert.equal(store.read(1).comments.length,1)
  assert.equal(store.archive().length,1)
  store.close()
})

import { validateBooks } from './daily.mjs'
import books from './books.config.ts'

test('史料設定は重複のない数字のPIDを1件以上受け付ける',()=>{
  assert.deepEqual(validateBooks(['123','456']),['123','456'])
  assert.equal(validateBooks(books).length,books.length)
  for(const invalid of [[],[''],['123','123'],['123a'],[123],['0'],[' 123']]){
    assert.throws(()=>validateBooks(invalid),/PID/)
  }
})

test('.env.example は秘密鍵なしでデモ起動できる', async () => {
  const { readFile } = await import('node:fs/promises')
  const { parseEnv } = await import('node:util')
  const env = parseEnv(await readFile(new URL('../.env.example', import.meta.url), 'utf8'))
  assert.equal(env.OPENAI_API_KEY, '')
  assert.equal(env.DEMO, '1')
  assert.ok(env.OPENAI_MODEL)
  assert.equal(env.DATA_DIR, '.data')
})

test('OpenAIの利用枠・キー上限と不明な429は即時再試行せず、本文も出力しない', async t=>{
  for (const code of ['insufficient_quota','api_key_spend_limit_exceeded',null]) {
    const mock=t.mock.method(globalThis,'fetch',async()=>Response.json({error:{code,message:'SECRET'}},{status:429}))
    await assert.rejects(publish({read:()=>null},{load:async()=>({text:'本文'})}),e=>{
      assert.match(e.message,/OpenAI HTTP 429/)
      assert.ok(e.message.includes(code || '原因不明'))
      assert.ok(!e.message.includes('SECRET'))
      return true
    })
    assert.equal(mock.mock.callCount(),1)
    mock.mock.restore()
  }
})

test('一時的な429はRetry-Afterに従って待つ',async t=>{
  const waits=[]
  const mock=t.mock.method(globalThis,'fetch',async()=>Response.json({error:{code:'rate_limit_exceeded'}},{status:429,headers:{'Retry-After':'12'}}))
  await assert.rejects(publish({read:()=>null},{load:async()=>({text:'本文'}),wait:async ms=>waits.push(ms)}),/rate_limit_exceeded/)
  assert.deepEqual(waits,[12000,12000])
  assert.equal(mock.mock.callCount(),3)
})

test('当日分は明示した場合だけ上書きし、失敗時も掲載とコメントを保持する', async t => {
  const store = openStore(':memory:')
  t.after(() => store.close())
  const old = { original:'旧文', translation:'旧訳', glossary:[], author:'旧著者', book_title:'旧書', pid:'1', page:1 }
  store.save({...old,original:'過去の原文'}, '2000-01-01')
  store.save(old, day())
  store.comment(2, '感想')
  const before = store.read()
  const text = '新'.repeat(30)
  const load = async () => ({text,author:'著者',book_title:'新書',pid:'2',page:3})
  const generate = async () => ({original:text,translation:'新訳',glossary:[{term:'新',meaning:'新しい'}]})
  const force = fn => publish(store,{load,generate:fn,force:true})
  assert.equal(await publish(store,{load,generate}),false)
  await assert.rejects(force(async()=>({})))
  assert.deepEqual(store.read(),before)
  assert.equal(await force(generate),true)
  const after = store.read()
  assert.deepEqual({...after},{...before,...await generate(),author:'著者',book_title:'新書',pid:'2',page:3})
  assert.equal(store.read(1).original,'過去の原文')
  assert.equal(store.archive().length,1)
})


import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'ocr-test-'))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  const fetchMock=t.mock.method(globalThis,'fetch',()=>assert.fail('外部通信を検出'))
  t.after(()=>assert.equal(fetchMock.mock.callCount(),0))
  return dir
}

test('PDF未取込でも通信せず既存の掲載を維持する',async t=>{
  const dir=fixture(t)
  const store=openStore(':memory:')
  t.after(()=>store.close())
  store.save({original:'元',translation:'訳',glossary:[],author:'著者',book_title:'書名',pid:'1',page:1},day())
  const before=store.read()
  await assert.rejects(publish(store,{force:true,pids:['123'],load:pid=>source(pid,dir)}),/123.json.*pnpm ocr/)
  assert.deepEqual(store.read(),before)
})

test('破損・未取込の史料を飛ばしてPDFの書誌とコマ番号を保存する',async t=>{
  const dir=fixture(t)
  t.mock.method(Math,'random',()=>0)
  writeFileSync(join(dir,'1.json'),'{')
  const text='本文'.repeat(20)
  const data={pid:'4',book_title:'書名',author:'著者',pages:[{page:10,text:'目次'},{page:11,text}]}
  writeFileSync(join(dir,'4.json'),JSON.stringify(data))
  const store=openStore(':memory:')
  t.after(()=>store.close())
  await publish(store,{pids:['1','2','3','4'],load:pid=>source(pid,dir),
    generate:async original=>({original,translation:'試訳',glossary:[]})})
  const row=store.read()
  assert.equal(row.pid,'4')
  assert.equal(row.book_title,'書名')
  assert.equal(row.page,11)
  assert.equal(row.original,text)
})

test('PID不一致と本文不足のOCRを拒否する',async t=>{
  const dir=fixture(t)
  for(const pid of ['456','123']){
    writeFileSync(join(dir,'123.json'),JSON.stringify({pid,book_title:'書名',author:'著者',pages:[{page:1,text:pid==='123'?'短文':'文'.repeat(40)}]}))
    await assert.rejects(source('123',dir),/OCR/)
  }
})


test('日次生成は指定したコマの両端を含み、範囲外を選ばない',async t=>{
  const dir=fixture(t)
  const pages=[9,10,11,12].map(page=>({page,text:'文'.repeat(30)}))
  writeFileSync(join(dir,'123.json'),JSON.stringify({pid:'123',book_title:'書',author:'著者',pages}))
  const read=async range=>(await source('123',dir,range)).page
  const random=t.mock.method(Math,'random',()=>0)
  assert.equal(await read([10,11]),10)
  random.mock.mockImplementation(()=>0.999)
  assert.equal(await read([10,11]),11)
  assert.equal(await read([10,10]),10)
  assert.equal(await read(undefined),12)
  for(const range of [[0,10],[12,11],[10.2,11],[10],[13,15]]) {
    await assert.rejects(read(range),/コマ/)
  }
})

test('日本語と空白を含むPDF名でPIDなしのまま掲載できる',async t=>{
  const dir=fixture(t)
  const file='御日誌 （上）.pdf'
  const book={file,range:[2,2]}
  const text='本文'.repeat(20)
  writeFileSync(join(dir,file+'.json'),JSON.stringify({file,book_title:'御日誌',author:'著者',pages:[{page:2,text}]}))
  const store=openStore(':memory:')
  t.after(()=>store.close())
  await publish(store,{pids:[book],load:b=>source(b,dir),generate:async original=>({original,translation:'訳',glossary:[]})})
  assert.equal(store.read().pid,null)
  assert.equal(store.read().book_title,'御日誌')
  for(const invalid of [[book,book],[{file:'../資料.pdf'}],[{file:'資料.txt'}]]) assert.throws(()=>validateBooks(invalid))
})

test('OCRに設定範囲を渡し、明示した開始・終了のみ上書きする',async()=>{
  const {ocrArgs}=await import('./ocr-args.mjs')
  const book={file:'資料 2.pdf',range:[1,18]}
  assert.deepEqual(ocrArgs(book,[]),['--from','1','--to','18'])
  assert.deepEqual(ocrArgs(book,['--from','4']),['--to','18','--from','4'])
  assert.deepEqual(ocrArgs(book,['--to=9']),['--from','1','--to=9'])
  assert.deepEqual(ocrArgs({file:'資料.pdf'},[]),[])
  assert.throws(()=>ocrArgs({...book,range:[18,1]},[]),/コマ/)
})
