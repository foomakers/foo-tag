import react from '@vitejs/plugin-react'
import mdx from 'fumadocs-mdx/vite'
import { resolve } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'
import * as config from './source.config'

export default defineConfig({
  plugins: [mdx(config), react()],
  // vitest 5 runs vite 8 (oxc), which honours tsconfig's Next-required jsx: preserve; transform JSX here
  oxc: { jsx: { runtime: 'automatic' } },
  resolve: { alias: { '@': resolve(__dirname) } },
  test: { exclude: [...configDefaults.exclude, '**/*.ct.test.tsx', '**/*.e2e.test.ts'] },
})
