import ts from 'typescript'

// H7の依存境界検査（AI-H7-P10）：直接 fetch / HTTP SDK / node:http モジュールの迂回をASTで検出する。
// 通信境界そのもの（guarded-fetch.ts・local-stub.ts）以外のC2モジュール・API・Workerに対して実行する。
const FORBIDDEN_CALLS = new Set(['fetch', 'axios', 'openai'])
const FORBIDDEN_MODULES = new Set(['undici', 'axios', 'node-fetch', 'openai', '@ai-sdk/openai', 'node:http', 'node:https', 'http', 'https'])

function isFetchReference(node: ts.Node): boolean {
  if (ts.isIdentifier(node) && node.text === 'fetch') return true
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'fetch') return true
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === 'fetch') return true
  return false
}

export function findDirectNetworkUsages(code: string, fileName = 'input.ts') {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const findings: Array<{ type: string; module?: string; name?: string; line: number }> = []
  const aliases = new Set<string>()
  const collectAliases = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isFetchReference(node.initializer)) {
      aliases.add(node.name.text)
    }
    ts.forEachChild(node, collectAliases)
  }
  collectAliases(sf)

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const m = node.moduleSpecifier.text
      if (FORBIDDEN_MODULES.has(m)) findings.push({ type: 'import', module: m, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 })
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression
      if ((ts.isIdentifier(expr) && (FORBIDDEN_CALLS.has(expr.text) || aliases.has(expr.text))) || isFetchReference(expr)) {
        findings.push({ type: 'call-fetch-or-http', name: expr.getText(sf).slice(0, 80), line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return findings
}
