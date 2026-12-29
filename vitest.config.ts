import { defineConfig, configDefaults } from 'vitest/config';

// This is the config vitest actually loads (`.ts` wins over `.js` by extension
// precedence), so the root suite's scope must live HERE — not in a shadowed
// vitest.config.js.
//   - include: only `.ts` tests, allowing `vitest --dir <subtree>` gates to
//     scan tests below that subtree.
//   - exclude: nested worktrees plus the manual live-network canaries
//     (test/canary/**) — canaries hit real third-party sites and are run by hand
//     via `npx vitest run test/canary/...`.
//   - globalSetup: the age-gated `.tmp-test` cleanup.
//   - setupFiles: resolves localtest.me to loopback without public DNS, and
//     shortens capture's waits for late sources.
//   - maxWorkers: many test files launch headless Chromium, so the default of
//     one worker per core would run ~30 browsers at once on a large runner and
//     exceed a 16 GB memory budget. Six workers keep the suite fast and bounded.
export default defineConfig({
  plugins: [{
    name: 'vitest-brace-list-filters',
    configureVitest({ project }) {
      const globTestFiles = project.globTestFiles.bind(project);
      // A POSIX shell can pass an unexpanded brace list as one argument.
      // Vitest treats positional filters as substrings, not globs.
      project.globTestFiles = (filters = []) => globTestFiles(filters.flatMap(filter => {
        const list = /^([^{}]*)\{([^,{}]+(?:,[^,{}]+)+)\}([^{}]*)$/.exec(filter);
        if (!list) return [filter];
        const [, prefix, alternatives, suffix] = list;
        return alternatives.split(',').map(alternative => `${prefix}${alternative}${suffix}`);
      }));
    },
  }],
  test: {
    maxWorkers: 6,
    globalSetup: ['./vitest.global-setup.ts'],
    setupFiles: ['./test/localtest.mjs', './test/settle-windows.ts'],
    include: ['**/*.test.ts'],
    exclude: [...configDefaults.exclude, '**/worktrees/**', '**/.claude/**', 'test/canary/**'],
    testTimeout: 15_000,
  },
});
