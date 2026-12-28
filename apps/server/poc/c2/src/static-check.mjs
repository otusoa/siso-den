import ts from 'typescript'

// 直接fetch / HTTPクライアントの迂回をASTで検出する（H7-P10の依存境界検査を既存TypeScriptのみで実装）
const FORBIDDEN_CALLS = new Set(['fetch', 'axios', 'openai'])
const FORBIDDEN_MODULES = new Set(['undici', 'axios', 'node-fetch', 'openai', '@ai-sdk/openai'])

function isFetchReference(node) {
  if (ts.isIdentifier(node) && node.text === 'fetch') return true
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'fetch') return true
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === 'fetch') return true
  return false
}

export function findDirectNetworkUsages(code, fileName = 'input.ts') {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const findings = []
  const aliases = new Set()
  // 先に fetch のエイリアス代入を収集する
  const collectAliases = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isFetchReference(node.initializer)) {
      aliases.add(node.name.text)
    }
    ts.forEachChild(node, collectAliases)
  }
  collectAliases(sf)

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const m = node.moduleSpecifier.text
      if (FORBIDDEN_MODULES.has(m) || m === 'node:http' || m === 'node:https' || m === 'http' || m === 'https') findings.push({ type: 'import', module: m, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 })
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
