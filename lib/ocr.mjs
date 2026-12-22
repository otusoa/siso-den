import { ocrArgs } from './ocr-args.mjs'
import { spawnSync } from 'node:child_process'
import books from './books.config.ts'
import { validateBooks } from './daily.mjs'
import { basename, join } from 'node:path'
import { existsSync } from 'node:fs'

const python = join('.data','ocr-env',process.platform==='win32'?'Scripts/python.exe':'bin/python')
if (!existsSync(python)) {
  console.error('OCR環境が見つかりません。READMEの「PDF取り込み」を参照してください。')
  process.exitCode=1
} else {
  const env={...process.env,PYTHONUTF8:'1'}
  delete env.OPENAI_API_KEY
  const args=process.argv.slice(2)
  const selected=args[0] && !args[0].startsWith('-') ? args.shift() : null
  const configured=validateBooks(books).filter(book=>book.file)
  const targets=selected ? [configured.find(book=>book.file===basename(selected)) ?? {file:basename(selected)}] : configured
  if(!targets.length) throw Error('books.config.ts にPDFを登録してください')
  if(!selected && targets.length>1 && args.includes('--replace')) throw Error('置換するPDF名を指定してください')
  for(const book of targets) {
    const path=selected && selected!==basename(selected) ? selected : join('sources',book.file)
    const metadata=[]
    for(const name of ['title','author','pid']) {
      if(book[name]) metadata.push('--'+name,book[name])
    }
    if(!selected && !args.length && existsSync(join(env.DATA_DIR || '.data','ocr',book.file+'.json'))) {
      console.log('取り込み済み',book.file)
      continue
    }
    const result=spawnSync(python,['lib/ocr.py',path,...metadata,...ocrArgs(book,args)],{stdio:'inherit',env})
    if(result.error) throw result.error
    if(result.status!==0) process.exitCode=result.status ?? 1
    if(args.includes('--help')) break
  }
}
