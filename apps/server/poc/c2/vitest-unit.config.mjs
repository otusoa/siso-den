const repoRoot = '/mnt/host/c/Users/otuso/pull-request/siso-den'
export default {
  root: `${repoRoot}/apps/server/poc/c2`,
  cacheDir: process.env.VITEST_CACHE_DIR || '/tmp/vitest-unit-cache',
  logLevel: 'info',
  server: {
    fs: { allow: [repoRoot, '/vitest'] },
  },
  test: {
    include: ['tests-vitest/unit/**/*.test.mjs'],
    pool: 'forks',
    fileParallelism: true,
    isolate: true,
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS || 4),
    testTimeout: 10_000,
    hookTimeout: 15_000,
  },
}
