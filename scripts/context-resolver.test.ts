import assert from 'node:assert/strict'
import test from 'node:test'
import { loadContext, resolveTask, validateContext } from './context-resolver.ts'

test('YAMLデータと依存関係が検証できる', () => {
  const context = loadContext()
  assert.equal(context.index.documents.length, 5)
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
    'POC-GUIDE', 'DB-H', 'INT',
  ])
  assert.deepEqual(result.documents.filter((document) => document.requirement === '条件付き').map((document) => document.id), ['ABSTRACT'])
  assert.ok(result.documents.every((document) => document.reasons.length > 0))
  assert.ok(result.decisions.some((decision) => decision.id === 'INT-C' && decision.status === 'final'))
})
