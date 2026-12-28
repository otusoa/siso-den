import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

// PoC Worker子プロセスのモジュール読み込みを9P(Windows bind mount)からコンテナ内overlayfs(/work/app)へ移す。
// 実行はコンテナ内1回のみ。製品ファイルはコピー元を読むだけで一切変更しない。
const repo = '/mnt/host/c/Users/otuso/pull-request/siso-den'
const appRoot = '/work/app'
fs.rmSync('/work/app', { recursive: true, force: true })
fs.mkdirSync(appRoot, { recursive: true })

const serverRequire = createRequire(`${repo}/apps/server/package.json`)
const visited = new Set()
function copyPkg(name, fromPaths) {
  if (visited.has(name)) return
  visited.add(name)
  const entryPath = serverRequire.resolve(name, { paths: fromPaths })
  let dir = fs.realpathSync(path.dirname(entryPath))
  let pkgJsonPath = path.join(dir, 'package.json')
  while (!fs.existsSync(pkgJsonPath) || JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).name !== name) {
    const parent = path.dirname(dir)
    if (parent === dir) throw new Error(`package.json not found for ${name}`)
    dir = parent
    pkgJsonPath = path.join(dir, 'package.json')
  }
  const pkgRealDir = dir
  const dest = path.join(appRoot, 'node_modules', name)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.cpSync(pkgRealDir, dest, { recursive: true, force: true })
  const pj = JSON.parse(fs.readFileSync(path.join(pkgRealDir, 'package.json'), 'utf8'))
  for (const dep of Object.keys(pj.dependencies || {})) copyPkg(dep, [pkgRealDir])
}
for (const rootPkg of ['zod', 'pg']) copyPkg(rootPkg, [`${repo}/apps/server`])

// PoCのmjs群と、子プロセスが相対importする最小限の製品TSを同じ相対階層でコピーする
const pocSrcDest = path.join(appRoot, 'poc/c2/src')
fs.mkdirSync(pocSrcDest, { recursive: true })
for (const f of fs.readdirSync(`${repo}/apps/server/poc/c2/src`)) {
  if (f.endsWith('.mjs')) fs.copyFileSync(path.join(`${repo}/apps/server/poc/c2/src`, f), path.join(pocSrcDest, f))
}
const prodFiles = [
  'src/evaluation/manifest.ts',
  'src/evaluation/results.ts',
  'src/evaluation/providers/openai-compatible.ts',
  'src/evaluation/providers/config.ts',
  'src/evaluation/providers/guarded-http.ts',
  'src/evaluation/providers/common.ts',
  'src/evaluation/providers/types.ts',
]
for (const rel of prodFiles) {
  const dest = path.join(appRoot, rel)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(path.join(`${repo}/apps/server`, rel), dest)
}
console.log(`local runtime prepared at ${appRoot}: ${visited.size} packages copied (${[...visited].join(',')})`)
