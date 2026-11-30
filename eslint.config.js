import js from '@eslint/js'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'coverage/', 'plugin/dist/', 'plugin/.orca/'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      // Logging goes through src/util/log.ts, which never prints content or secrets.
      'no-console': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }]
    }
  },
  {
    files: ['test/**/*.ts'],
    rules: { '@typescript-eslint/no-non-null-assertion': 'off' }
  },
  {
    files: ['src/util/log.ts', 'src/cli/**/*.ts'],
    rules: { 'no-console': 'off' }
  }
)
