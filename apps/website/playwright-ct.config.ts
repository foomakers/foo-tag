import { defineConfig, devices } from '@playwright/experimental-ct-react'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

const mock = (name: string): string => resolve(import.meta.dirname, 'playwright/mocks', name)

export default defineConfig({
  testMatch: '**/*.ct.test.tsx',
  use: {
    ctPort: 3101,
    ctViteConfig: {
      plugins: [react()],
      resolve: {
        alias: {
          'next/link': mock('next-link.tsx'),
          'next/navigation': mock('next-navigation.ts'),
        },
      },
    },
  },
  projects: [{ name: 'chromium', use: devices['Desktop Chrome'] }],
})
