const base = require('@learnn/eslint-config/eslint.config.cjs')

module.exports = [
  {
    ignores: [
      '.source/**',
      '.next/**',
      'out/**',
      'next-env.d.ts',
      'source.generated.ts',
      'playwright/.cache/**',
      'test-results/**',
    ],
  },
  ...base,
]
