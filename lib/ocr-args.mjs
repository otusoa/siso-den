export function ocrArgs(book, args) {
  const defaults = []
  if (book.range !== undefined) {
    const range = book.range
    if (!Array.isArray(range) || range.length !== 2 ||
        !range.every(n => Number.isSafeInteger(n) && n > 0) || range[0] > range[1]) {
      throw Error(book.file + ' のコマ範囲を確認してください')
    }
    for (const [flag, value] of [['--from', range[0]], ['--to', range[1]]]) {
      if (!args.some(arg => arg === flag || arg.startsWith(flag + '='))) {
        defaults.push(flag, String(value))
      }
    }
  }
  return [...defaults, ...args]
}
