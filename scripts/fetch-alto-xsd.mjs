// ALTO 4.4 と Library of Congress METS 用 XLink の固定版 XSD を取得し、SHA-256 を検証して保存する。
// ハッシュは lib/ocr_alto.py の固定値と一致させる。既存ファイルがある場合も内容を検証する。
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('..', import.meta.url))
const outDir = join(root, '.data', 'xsd')
const targets = [
  {
    name: 'alto-4-4.xsd',
    url: 'https://www.loc.gov/standards/alto/v4/alto-4-4.xsd',
    sha256: '5564fd29d2dd090d8102b8a0aa081906afd677cd5ecc632312e56f21ea14702b',
  },
  {
    name: 'xlink.xsd',
    url: 'https://www.loc.gov/standards/mets/xlink.xsd',
    sha256: 'f1f5bb6003165cdd8f6c1fcc32f8fd1f965e1681010f3b9806d9460bcffa8a3c',
  },
]

await mkdir(outDir, { recursive: true })
for (const target of targets) {
  const response = await fetch(target.url)
  if (!response.ok) throw new Error(`取得に失敗しました: ${target.name} HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== target.sha256) throw new Error(`SHA-256が固定値と一致しません: ${target.name}`)
  await writeFile(join(outDir, target.name), bytes)
  console.log(`${target.name}: SHA-256検証済みで保存しました`)
}
