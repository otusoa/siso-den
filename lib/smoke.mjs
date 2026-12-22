import {spawn} from 'node:child_process'
import {mkdtempSync,rmSync,cpSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import assert from 'node:assert/strict'
const dir=mkdtempSync(join(tmpdir(),'shiso-'))
const dev=process.argv.includes('--dev')
if(dev){
  for(const path of ['app','server','lib','nuxt.config.ts','package.json']){
    cpSync(path,join(dir,path),{recursive:true})
  }
  symlinkSync(join(process.cwd(),'node_modules'),join(dir,'node_modules'),'junction')
}
const args=dev ? ['node_modules/nuxt/bin/nuxt.mjs','dev','--no-fork','--port','43913','--host','127.0.0.1'] : ['.output/server/index.mjs']
const server=spawn(process.execPath,args,{cwd:dev?dir:process.cwd(),env:{...process.env,DEMO:'1',DATA_DIR:dir,HOST:'127.0.0.1',PORT:'43913'},stdio:['ignore','pipe','inherit']})
try {
  server.stdout.pipe(process.stdout)
  for(let i=0; i<120; i++){
    if(server.exitCode!==null) throw Error('Server exited')
    try {
      const check=await fetch('http://127.0.0.1:43913/api/thought',{signal:AbortSignal.timeout(20000)})
      const body=await check.text()
      if(check.status===200 && body.includes('神理の手引')) break
      if(body.includes('Cannot find module') || i===119) throw Error(body.slice(0,500))
    } catch(e) {
      if(e.cause?.code!=='ECONNREFUSED'||i===119) throw e
    }
    await new Promise(resolve=>setTimeout(resolve,250))
  }
  for(const [path,id,status] of [['/',0,200],['/archive',0,200],['/archive/1',0,200],['/api/comments',1,409],['/api/comments',2,201],['/api/comments',2,429],['/api/thought',0,200]]){
    const res=await fetch('http://127.0.0.1:43913'+path,id?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,content:'テスト投稿'})}:{})
    const body=await res.text()
    console.log(path,res.status)
    assert.equal(res.status,status,body.slice(0,150))
    if(!id) assert.ok(body.includes(path==='/api/thought'?'テスト投稿':'神理の手引'))
  }
} finally {
  server.kill()
  if(server.exitCode===null && !server.signalCode) await once(server,'exit')
  rmSync(dir,{recursive:true,force:true})
}


