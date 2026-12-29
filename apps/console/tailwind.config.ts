import brandPreset from '@learnn/brand/tailwind-preset'
import type { Config } from 'tailwindcss'

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}', '../../packages/brand/src/**/*.{ts,tsx}'],
  presets: [brandPreset as Partial<Config>],
  darkMode: 'class',
} satisfies Config
