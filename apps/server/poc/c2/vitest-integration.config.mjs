const repoRoot = '/mnt/host/c/Users/otuso/pull-request/siso-den'
export default {
  root: `${repoRoot}/apps/server/poc/c2`,
  cacheDir: process.env.VITEST_CACHE_DIR || '/tmp/vitest-integration-cache',
  logLevel: 'info',
  server: {
    fs: { allow: [repoRoot, '/vitest'] },
  },
  test: {
    include: ['tests-vitest/integration/**/*.test.mjs'],
    pool: 'forks',
    fileParallelism: process.env.VITEST_FILE_PARALLEL !== 'false',
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS || 2),
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
}
