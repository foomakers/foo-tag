// Type-aware rules for a package's production sources (its tsconfig excludes tests).
module.exports = tsconfigRootDir => ({
  files: ['src/**/*.ts'],
  ignores: ['src/**/*.test.ts', 'src/**/__tests__/**'],
  languageOptions: { parserOptions: { projectService: true, tsconfigRootDir } },
  rules: { '@typescript-eslint/no-floating-promises': 'error' },
})
