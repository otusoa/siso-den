import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

export default {
  root,
  cacheDir: `${repoRoot}/.data/vitest-c2-cache/unit`,
  server: { fs: { allow: [repoRoot] } },
  test: {
    include: ['tests-c2/unit/**/*.test.mjs'],
    pool: 'forks',
    fileParallelism: true,
    maxWorkers: 4,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
}
