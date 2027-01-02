import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import { daemonEntries, daemonReachability } from './scripts/daemon-reachability.mjs';
import { daemonRules } from './scripts/daemon-lint-rules.mjs';
import { catchLintPlugin, catchRules } from './scripts/catch-lint-rules.mjs';

const root = import.meta.dirname;
const graph = await daemonReachability({ root, entries: await daemonEntries(root) });
if (graph.issues.length > 0) throw new Error(JSON.stringify(graph.issues));
const daemonOverrides = [{ files: graph.files, rules: {
  ...daemonRules,
  '@typescript-eslint/no-floating-promises': 'error',
} }];

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'eval/*.mjs',
            'eval/asserts/*.mjs',
            'eval/providers/cli-review.test.mjs',
            'eval/scripts/*.mjs',
            'scripts/test-classification.mjs',
            'scripts/verify-deepseek-sdk-lock.mjs',
            'scripts/verify-deepseek-sdk-lock.d.mts',
            'scripts/pi-provider-live-smoke.mjs',
            'src/infra/deepseek-harness/*.mjs',
            'scripts/test-classification.mjs',
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  {
    files: ['eval/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        AbortController: 'readonly',
        structuredClone: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
      },
    },
  },
  {
    files: ['src/infra/deepseek-harness/runtime-supervisor.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        setTimeout: 'readonly',
      },
    },
  },
  {
    files: ['scripts/pi-provider-live-smoke.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        AbortController: 'readonly',
        AbortSignal: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
      },
    },
  },
  {
    files: ['eval/fixtures/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        projectService: false,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    files: ['web-ui/public/markdown-view.js'],
    languageOptions: {
      globals: { document: 'readonly' },
      parserOptions: { projectService: false },
    },
  },
  {
    files: ['web-ui/public/speech-input.js'],
    languageOptions: { parserOptions: { projectService: false } },
  },
  ...daemonOverrides,
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { takt: catchLintPlugin },
    rules: catchRules,
  },
  {
    ignores: ['dist/', 'node_modules/', '*.config.js', 'src/__tests__/'],
  }
);
