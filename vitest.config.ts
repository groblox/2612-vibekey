import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Live tests hit the real GitHub API; run them with `npm run test:live`.
    exclude: process.env.VIBEKEY_LIVE === '1' ? configDefaults.exclude : [...configDefaults.exclude, 'tests/live/**'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
  },
});
