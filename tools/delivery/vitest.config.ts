import { defineConfig } from 'vitest/config'

// Run tests from source only; never the compiled mirror under dist/.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
  },
})
