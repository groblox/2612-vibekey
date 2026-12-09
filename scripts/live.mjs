// `npm run test:live` — runs the network tests that hit the real GitHub API (read-only).
import { spawnSync } from 'node:child_process';
const r = spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['vitest', 'run', 'tests/live'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, VIBEKEY_LIVE: '1' },
});
process.exit(r.status ?? 1);
