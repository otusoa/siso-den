import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

export default {
  root,
  cacheDir: `${repoRoot}/.data/vitest-c2-cache/integration`,
  server: { fs: { allow: [repoRoot] } },
  test: {
    include: ['tests-c2/integration/**/*.test.mjs'],
    pool: 'forks',
    // DBの予算枠・共有Registry・外部プロセスを共有するためファイル間は直列化（C2-PoC-10方針）
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 90_000,
    hookTimeout: 60_000,
  },
}
