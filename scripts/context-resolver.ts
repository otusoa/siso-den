import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as YAML from 'yaml'
import { z } from 'zod'

const documentSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  url: z.url(),
  dependsOn: z.array(z.string()),
})

const indexSchema = z.object({
  version: z.number().int().positive(),
  sourceOfTruth: z.url(),
  documents: z.array(documentSchema).min(1),
})

const decisionsSchema = z.object({
  decisions: z.array(z.object({
    id: z.string().min(1),
    status: z.enum(['final', 'conditional', 'unresolved']),
    statement: z.string().min(1),
    sourceDocument: z.string().min(1),
    rationale: z.string().min(1),
  })),
})

const taskReferenceSchema = z.object({ id: z.string().min(1), reason: z.string().min(1) })
const tasksSchema = z.object({
  tasks: z.array(z.object({
    id: z.string().min(1),
    title: z.string().min(1),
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
  if (errors.length) throw new Error(errors.join('\n'))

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
    for (const dependency of document.dependsOn) checkReference(document.id, dependency)
  }
  for (const decision of context.decisions.decisions) checkReference(decision.id, decision.sourceDocument)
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

  const graph = new Map(context.index.documents.map((document) => [document.id, document.dependsOn]))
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

export function resolveTask(context: ContextData, taskId: string) {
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
    for (const reference of references) {
      include(reference.id, requirement, reference.reason)
      const document = documents.get(reference.id)
      if (!document) continue
      for (const dependency of document.dependsOn) {
        include(dependency, requirement, `${reference.id} の直接依存文書`)
      }
    }
  }
  addReferences(task.requiredDocuments, '必須')
  addReferences(task.conditionalDocuments, '条件付き')

  return {
    task,
    documents: [...selected].map(([id, selection]) => ({
      ...documents.get(id)!,
      ...selection,
    })),
    decisions: context.decisions.decisions.filter((decision) => selected.has(decision.sourceDocument)),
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

function main() {
  const context = loadContext()
  const command = process.argv[2]
  if (command === 'validate') {
    console.log(`Context YAMLと参照関係は有効です（${context.index.documents.length}文書、${context.tasks.tasks.length} Task）。`)
    return
  }
  if (command !== 'task' || !process.argv[3]) {
    throw new Error('使い方: pnpm context:validate | pnpm context:task <PoC ID>')
  }

  const result = resolveTask(context, process.argv[3])
  console.log(`${result.task.id}: ${result.task.title}`)
  for (const document of result.documents) {
    console.log(`\n[${document.requirement}] ${document.id} — ${document.title}`)
    console.log(document.url)
    for (const reason of document.reasons) console.log(`  選定理由: ${reason}`)
  }
  for (const decision of result.decisions) {
    console.log(`\n[決定: ${decision.status}] ${decision.id}: ${decision.statement}`)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
