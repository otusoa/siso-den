import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as YAML from 'yaml'
import { z } from 'zod'
import { cacheStatus, readJson, syncDocument, writeJson } from './context-cache.ts'

const documentSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  url: z.url(),
  dependsOn: z.array(z.string()),
  status: z.enum(['active', 'superseded', 'archived']).default('active'),
  kind: z.string().min(1).default('research'),
  section: z.string().optional(),
  relations: z.object({
    depends_on: z.array(z.string()).default([]), references: z.array(z.string()).default([]),
    integrates: z.array(z.string()).default([]), constrains: z.array(z.string()).default([]),
    supersedes: z.array(z.string()).default([]), validates: z.array(z.string()).default([]),
  }).strict().prefault({}),
})

const indexSchema = z.object({
  version: z.number().int().positive(),
  sourceOfTruth: z.url(),
  documents: z.array(documentSchema).min(1),
})

const decisionsSchema = z.object({
  decisions: z.array(z.object({
    id: z.string().min(1),
    status: z.enum(['final', 'conditional', 'preferred', 'unresolved', 'superseded']),
    verificationStatus: z.enum(['not_started', 'partial', 'passed', 'failed', 'blocked']),
    supersedes: z.array(z.string()).default([]),
    statement: z.string().min(1),
    sourceDocument: z.string().min(1),
    rationale: z.string().min(1),
  })),
})

const taskReferenceSchema = z.object({ id: z.string().min(1), reason: z.string().min(1) })
const tasksSchema = z.object({
  tasks: z.array(z.object({
    id: z.string().regex(/^[A-Z][A-Z0-9-]*$/),
    title: z.string().min(1),
    summary: z.string().optional(),
    requiredDocuments: z.array(taskReferenceSchema),
    conditionalDocuments: z.array(taskReferenceSchema.extend({ condition: z.string().min(1) })),
  })),
})

const manifestSchema = z.object({
  policy: z.string().min(1),
  checkedAt: z.iso.date(),
  documents: z.array(z.object({ id: z.string().min(1), revision: z.number().int().positive() })),
})

export type ContextData = {
  index: z.infer<typeof indexSchema>
  decisions: z.infer<typeof decisionsSchema>
  tasks: z.infer<typeof tasksSchema>
  manifest: z.infer<typeof manifestSchema>
}

export function validateContext(raw: Record<string, unknown>): ContextData {
  const parsed = {
    index: indexSchema.safeParse(raw.index),
    decisions: decisionsSchema.safeParse(raw.decisions),
    tasks: tasksSchema.safeParse(raw.tasks),
    manifest: manifestSchema.safeParse(raw.manifest),
  }
  const errors: string[] = []
  for (const [name, result] of Object.entries(parsed)) {
    if (!result.success) {
      errors.push(...result.error.issues.map((issue) => `${name}: ${issue.path.join('.')}: ${issue.message}`))
    }
  }
  if (!parsed.index.success || !parsed.decisions.success || !parsed.tasks.success || !parsed.manifest.success) {
    throw new Error(errors.join('\n'))
  }

  const context = {
    index: parsed.index.data,
    decisions: parsed.decisions.data,
    tasks: parsed.tasks.data,
    manifest: parsed.manifest.data,
  }
  const ids = new Set<string>()
  for (const document of context.index.documents) {
    if (ids.has(document.id)) errors.push(`文書IDが重複しています: ${document.id}`)
    ids.add(document.id)
  }

  const checkReference = (from: string, to: string) => {
    if (!ids.has(to)) errors.push(`参照先がありません: ${from} -> ${to}`)
  }
  for (const document of context.index.documents) {
    for (const [relation, targets] of Object.entries(document.relations)) {
      for (const target of targets) {
        if (target === document.id) errors.push(`自己参照: ${document.id} (${relation})`)
        if ((relation === 'validates' || relation === 'constrains') &&
          context.tasks.tasks.some(task => task.id === target)) continue
        checkReference(document.id, target)
      }
    }
    for (const target of document.dependsOn) checkReference(document.id, target)
  }
  const decisionIds = new Set<string>()
  for (const decision of context.decisions.decisions) {
    checkReference(decision.id, decision.sourceDocument)
    if (decisionIds.has(decision.id)) errors.push(`決定IDが重複しています: ${decision.id}`)
    decisionIds.add(decision.id)
  }
  for (const decision of context.decisions.decisions) for (const old of decision.supersedes) {
    if (!context.decisions.decisions.some(candidate => candidate.id === old && candidate.status === 'superseded') || decision.id === old) {
      errors.push(`旧決定への参照が不正です: ${decision.id} -> ${old}`)
    }
  }
  for (const task of context.tasks.tasks) {
    for (const reference of [...task.requiredDocuments, ...task.conditionalDocuments]) {
      checkReference(task.id, reference.id)
    }
  }
  for (const document of context.manifest.documents) checkReference('manifest', document.id)

  const taskIds = new Set<string>()
  for (const task of context.tasks.tasks) {
    if (taskIds.has(task.id)) errors.push(`Task IDが重複しています: ${task.id}`)
    taskIds.add(task.id)
  }

  const graph = new Map(context.index.documents.map((document) => [document.id, [...document.dependsOn, ...document.relations.depends_on]]))
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string, path: string[]) => {
    if (visiting.has(id)) {
      errors.push(`依存関係が循環しています: ${[...path, id].join(' -> ')}`)
      return
    }
    if (visited.has(id)) return
    visiting.add(id)
    for (const dependency of graph.get(id) ?? []) {
      if (graph.has(dependency)) visit(dependency, [...path, id])
    }
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of graph.keys()) visit(id, [])

  if (errors.length) throw new Error(errors.join('\n'))
  return context
}

export function resolveTask(context: ContextData, taskId: string, maxDepth = 2) {
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 3) throw new Error('依存深度は0〜3')
  const task = context.tasks.tasks.find((candidate) => candidate.id === taskId)
  if (!task) throw new Error(`PoC IDが見つかりません: ${taskId}`)
  const documents = new Map(context.index.documents.map((document) => [document.id, document]))
  const selected = new Map<string, { requirement: '必須' | '条件付き'; reasons: string[] }>()

  const include = (id: string, requirement: '必須' | '条件付き', reason: string) => {
    const existing = selected.get(id)
    if (existing) {
      if (requirement === '必須') existing.requirement = '必須'
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason)
    } else {
      selected.set(id, { requirement, reasons: [reason] })
    }
  }

  const addReferences = (references: Array<{ id: string; reason: string }>, requirement: '必須' | '条件付き') => {
    const queue: Array<{ id: string; reason: string; depth: number }> = []
    for (const reference of references) {
      include(reference.id, requirement, 'condition' in reference ? `${reference.reason} 条件: ${reference.condition}` : reference.reason)
      queue.push({ id: reference.id, reason: reference.reason, depth: 0 })
    }
    const traversed = new Set<string>()
    while (queue.length) {
      const current = queue.shift()!
      if (current.depth >= maxDepth || traversed.has(current.id)) continue
      traversed.add(current.id)
      const document = documents.get(current.id)
      if (!document) continue
      for (const dependency of [...document.dependsOn, ...document.relations.depends_on]) {
        include(dependency, requirement, `${current.id} の依存文書（深さ ${current.depth + 1}）`)
        queue.push({ id: dependency, reason: current.id, depth: current.depth + 1 })
      }
    }
  }
  addReferences(task.requiredDocuments, '必須')
  addReferences(task.conditionalDocuments, '条件付き')

  const replacedDocuments = new Set([...selected.keys()].flatMap(id =>
    documents.get(id)?.status === 'active' ? documents.get(id)!.relations.supersedes : [],
  ))
  const related = context.decisions.decisions.filter(decision => selected.has(decision.sourceDocument))
  const superseded = new Set(related.flatMap(decision => decision.supersedes))
  return {
    task,
    documents: [...selected].filter(([id, selection]) =>
      !replacedDocuments.has(id) || selection.requirement === '必須',
    ).map(([id, selection]) => ({
      ...documents.get(id)!,
      ...selection,
    })),
    decisions: related.filter(decision => decision.status !== 'superseded' && !superseded.has(decision.id)),
  }
}

export function loadContext(root = process.cwd()): ContextData {
  const readYaml = (path: string) => YAML.parse(readFileSync(resolve(root, path), 'utf8')) as Record<string, unknown>
  return validateContext({
    index: readYaml('docs/ai-context/INDEX.yml'),
    decisions: readYaml('docs/ai-context/decisions.yml'),
    tasks: readYaml('docs/ai-context/tasks.yml'),
    manifest: readYaml('docs/ai-context/cache/manifest.yml'),
  })
}

const progressSchema = z.strictObject({
  summary: z.string().min(1),
  next: z.array(z.string()),
  verification: z.array(z.object({ command: z.string(), result: z.enum(['passed', 'failed', 'blocked', 'not_run']), evidence: z.string() })),
  consultedDocuments: z.array(z.string()),
  consultedDecisions: z.array(z.string()),
})

export function createManifest(context: ContextData, taskId: string, root: string, includeConditional = false, syncStates: Record<string, string> = {}) {
  const { task, documents, decisions } = resolveTask(context, taskId)
  return {
    version: 1, taskId: task.id, title: task.title, generatedAt: new Date().toISOString(),
    sourceOfTruth: context.index.sourceOfTruth,
    summary: task.summary,
    documents: documents.map(({ id, url, requirement, reasons, section }, index) => ({
      id, url, requirement, reasons, priority: index + 1,
      sync: requirement === '必須' || includeConditional,
      syncStatus: syncStates[url] ?? 'not_attempted',
      section,
      cache: cacheStatus(root, url),
    })),
    decisions,
  }
}

export async function main(args = process.argv.slice(2), root = resolve('.data/ai-context'), token = process.env.OUTLINE_API_TOKEN, request = fetch) {
  const context = loadContext()
  const [command, argument, flag] = args
  if (command === 'validate') {
    console.log(`Context YAMLと参照関係は有効です（${context.index.documents.length}文書、${context.tasks.tasks.length} Task）。`)
    return
  }
  const activePath = resolve(root, 'active.json')
  const activeSchema = z.object({ taskId: z.string(), includeConditional: z.boolean() })
  if (command === 'prepare' || command === 'sync' || command === 'status' || command === 'save') {
    const savedActive = command === 'prepare' ? undefined : readJson(activePath)
    if (command !== 'prepare' && savedActive === undefined) throw new Error('先に pnpm context:prepare <PoC ID> を実行してください')
    const active = command === 'prepare'
      ? activeSchema.parse({ taskId: argument, includeConditional: flag === '--include-conditional' })
      : activeSchema.parse(savedActive)
    const getManifest = () => createManifest(context, active.taskId, root, active.includeConditional)
    const manifest = getManifest()
    const manifestPath = resolve(root, active.taskId + '.manifest.json')
    const progressPath = resolve(root, active.taskId + '.progress.json')
    const syncStatePath = resolve(root, active.taskId + '.sync.json')
    if (command === 'prepare') {
      writeJson(manifestPath, manifest)
      writeJson(activePath, active)
    }
    if (command === 'sync') {
      if (!token) throw new Error('OUTLINE_API_TOKEN が未設定です。保存済み原典の最新性は未確認です。')
      const urls = new Set(manifest.documents.filter(doc => doc.sync).map(doc => doc.url))
      let failures = 0
      const syncStates: Record<string, string> = {}
      for (const url of urls) {
        try {
          syncStates[url] = await syncDocument(root, url, token, request)
          console.log(url, syncStates[url])
        } catch {
          failures++
          syncStates[url] = 'failed'
          console.error(url, '取得失敗。保存済み原典の最新性は未確認です。')
        }
      }
      writeJson(syncStatePath, syncStates)
      writeJson(manifestPath, createManifest(context, active.taskId, root, active.includeConditional, syncStates))
      if (failures) throw new Error(`${failures}文書の同期に失敗しました`)
    }
    if (command === 'save') {
      if (!argument) throw new Error('使い方: pnpm context:save <進捗JSON>')
      const progress = progressSchema.parse(readJson(argument))
      for (const id of progress.consultedDocuments) {
        if (!manifest.documents.some(doc => doc.id === id)) throw new Error(`Manifestにない文書: ${id}`)
      }
      for (const id of progress.consultedDecisions) {
        if (!manifest.decisions.some(decision => decision.id === id)) throw new Error(`Manifestにない決定: ${id}`)
      }
      const references = manifest.documents.filter(doc => progress.consultedDocuments.includes(doc.id))
        .map(({ id, url, cache }) => ({ id, url, availableCacheRevision: cache.revision }))
      writeJson(progressPath, { ...progress, references, taskId: active.taskId, savedAt: new Date().toISOString() })
    }
    const syncStates = (readJson(syncStatePath) ?? {}) as Record<string, string>
    console.log(JSON.stringify({ manifestPath, manifest: createManifest(context, active.taskId, root, active.includeConditional, syncStates), progress: readJson(progressPath) }, null, 2))
    return
  }
  if (command !== 'task' || !argument) throw new Error('使い方: pnpm context:task <PoC ID>')
  const result = resolveTask(context, argument)
  console.log(`${result.task.id}: ${result.task.title}`)
  for (const document of result.documents) {
    console.log(`\n[${document.requirement}] ${document.id} — ${document.title}`)
    console.log(document.url)
    for (const reason of document.reasons) console.log(`  選定理由: ${reason}`)
  }
  for (const decision of result.decisions) {
    console.log(`\n[決定: ${decision.status} / 検証: ${decision.verificationStatus}] ${decision.id}: ${decision.statement}`)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
