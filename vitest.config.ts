import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
    // Never touch the developer's real stats file from tests.
    env: { TOKEN_SAVER_STATS_DIR: mkdtempSync(path.join(tmpdir(), 'tsm-stats-')) },
  },
});
