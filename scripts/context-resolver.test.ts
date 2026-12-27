import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cacheStatus, readJson, syncDocument, writeJson } from './context-cache.ts'
import { createManifest, loadContext, main, resolveTask, validateContext } from './context-resolver.ts'

test('YAMLデータと依存関係が検証できる', () => {
  const context = loadContext()
  assert.equal(context.index.documents.length, 27)
})

test('重複した文書IDを拒否する', () => {
  const context = loadContext()
  const documents = [...context.index.documents, context.index.documents[0]]
  assert.throws(() => validateContext({ ...context, index: { ...context.index, documents } }), /文書IDが重複/)
})

test('存在しない参照先を拒否する', () => {
  const context = loadContext()
  const tasks = structuredClone(context.tasks)
  tasks.tasks[0].requiredDocuments.push({ id: 'MISSING', reason: 'fixture' })
  assert.throws(() => validateContext({ ...context, tasks }), /参照先がありません/)
})

test('依存関係の循環を拒否する', () => {
  const context = loadContext()
  const documents = context.index.documents.map((document) => document.id === 'DB-H'
    ? { ...document, dependsOn: ['INT'] }
    : document)
  assert.throws(() => validateContext({ ...context, index: { ...context.index, documents } }), /依存関係が循環/)
})

test('INT-T04は必須と条件付き文書を理由付きで解決する', () => {
  const result = resolveTask(loadContext(), 'INT-T04')
  assert.deepEqual(result.documents.filter((document) => document.requirement === '必須').map((document) => document.id), [
    'POC-GUIDE', 'INT', 'DB-H',
  ])
  assert.deepEqual(result.documents.filter((document) => document.requirement === '条件付き').map((document) => document.id), ['ABSTRACT'])
  assert.ok(result.documents.every((document) => document.reasons.length > 0))
  assert.ok(result.decisions.some((decision) => decision.id === 'INT-C' && decision.status === 'final'))
})

test('推移依存と深度上限', () => {
  const data = loadContext()
  data.tasks.tasks.find(task => task.id === 'INT-T04')!.requiredDocuments = [{ id: 'POC-GUIDE', reason: '検証' }]
  data.index.documents.find(doc => doc.id === 'POC-GUIDE')!.dependsOn = ['INT']
  assert.ok(!resolveTask(data, 'INT-T04', 1).documents.some(doc => doc.id === 'DB-H'))
  assert.ok(resolveTask(data, 'INT-T04', 2).documents.some(doc => doc.id === 'DB-H'))
})

test('取得関係はdepends_onのみ。references、integrates、constrainsは索引参照に留める', () => {
  const data = loadContext()
  const poc = data.index.documents.find(doc => doc.id === 'POC-GUIDE')!
  poc.dependsOn = []
  poc.relations.depends_on = []
  poc.relations.references = ['DB-H']
  poc.relations.integrates = ['DB-H']
  poc.relations.constrains = ['DB-H']
  const result = resolveTask(data, 'INT-T01', 2)
  assert.ok(!result.documents.some(doc => doc.id === 'DB-H'))
  poc.relations.depends_on = ['DB-H']
  assert.ok(resolveTask(data, 'INT-T01', 2).documents.some(doc => doc.id === 'DB-H'))
})

test('旧決定の除外と検証状態の独立', () => {
  const result = resolveTask(loadContext(), 'INT-T04')
  assert.ok(!result.decisions.some(decision => decision.id === 'INT-C-INITIAL-F'))
  assert.equal(result.decisions.find(decision => decision.id === 'INT-C')?.verificationStatus, 'not_started')
})

test('不正な関係種別を拒否', () => {
  const data = loadContext()
  Object.assign(data.index.documents[0].relations, { invalid: ['INT'] })
  assert.throws(() => validateContext(data), /invalid/)
})

test('T04のManifest、キャッシュ更新と引き継ぎ', async () => {
  const root = mkdtempSync(join(tmpdir(), 'siso-context-'))
  try {
    await main(['prepare', 'INT-T04'], root)
    const manifest = createManifest(loadContext(), 'INT-T04', root)
    assert.equal(manifest.documents.filter(doc => doc.sync).length, 3)
    const url = manifest.documents[0].url
    let revision = 1
    const mock: typeof fetch = async (_, init) => {
      assert.equal(init?.method, 'POST')
      return Response.json({ data: { revision, text: '原典 ' + revision } })
    }
    assert.equal(await syncDocument(root, url, 'fixture', mock), 'updated')
    assert.equal(await syncDocument(root, url, 'fixture', mock), 'unchanged')
    const concurrent = await Promise.all([
      syncDocument(root, url, 'fixture', mock),
      syncDocument(root, url, 'fixture', mock),
    ])
    assert.deepEqual(concurrent.sort(), ['unchanged', 'unchanged'])
    revision++
    assert.equal(await syncDocument(root, url, 'fixture', mock), 'updated')
    revision = 1
    await assert.rejects(syncDocument(root, url, 'fixture', mock), /古いリビジョン/)
    revision = 2
    await assert.rejects(syncDocument(root, url, 'fixture', async () => new Response(null, { status: 503 })), /503/)
    const cached = cacheStatus(root, url)
    assert.equal(cached.state, 'cached_unconfirmed')
    assert.equal(cached.revision, 2)
    writeFileSync(cached.path, JSON.stringify({ ...cached, text: '改変' }))
    assert.equal(cacheStatus(root, url).state, 'invalid')
    let fetches = 0
    await main(['sync'], root, 'fixture', async (input, init) => {
      fetches++
      return mock(input, init)
    })
    assert.equal(fetches, 3)
    assert.equal(cacheStatus(root, url).revision, 2)
    const input = join(root, 'input.json')
    writeJson(input, { summary: '途中', next: ['再開'], verification: [], consultedDocuments: ['INT'], consultedDecisions: ['INT-C'] })
    await main(['save', input], root)
    assert.deepEqual((readJson(join(root, 'INT-T04.progress.json')) as { next: string[] }).next, ['再開'])
    await main(['status'], root)
    await assert.rejects(main(['sync'], root, ''), /未設定/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('異常終了したプロセスの残存ロックを後続同期が回収する', async () => {
  const root = mkdtempSync(join(tmpdir(), 'siso-lock-'))
  try {
    const url = 'https://outline-wiki.pitamai.com/doc/example'
    const { state, path } = cacheStatus(root, url)
    assert.equal(state, 'missing')
    mkdirSync(join(root, 'originals'), { recursive: true })
    writeFileSync(path + '.lock', JSON.stringify({ pid: 2147483647 }))
    const response: typeof fetch = async () => Response.json({ data: { revision: 1, text: 'ok' } })
    assert.equal(await syncDocument(root, url, 'fixture', response), 'updated')
    assert.equal(cacheStatus(root, url).state, 'cached_unconfirmed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('同期失敗をManifestに記録し、古いキャッシュを未確認のまま保つ', async () => {
  const root = mkdtempSync(join(tmpdir(), 'siso-failed-sync-'))
  try {
    await main(['prepare', 'INT-T04'], root)
    await main(['sync'], root, 'fixture', async () => Response.json({ data: { revision: 7, text: 'cached source' } }))
    await assert.rejects(main(['sync'], root, 'fixture', async () => new Response(null, { status: 503 })), /同期に失敗/)
    const manifest = JSON.parse(readFileSync(join(root, 'INT-T04.manifest.json'), 'utf8'))
    assert.ok(manifest.documents.filter((doc: { sync: boolean }) => doc.sync)
      .every((doc: { syncStatus: string; cache: { state: string; revision: number } }) => doc.syncStatus === 'failed' && doc.cache.state === 'cached_unconfirmed' && doc.cache.revision === 7))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
