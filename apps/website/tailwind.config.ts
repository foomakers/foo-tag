import brandPreset from '@learnn/brand/tailwind-preset'
import { createPreset } from 'fumadocs-ui/tailwind-plugin'
import type { Config } from 'tailwindcss'
import { fumadocsBrandPreset } from './lib/fumadocs-theme'

// next/font exposes the brand families as these variables (see app/layout.tsx); the literal name is the fallback.
const fonts = {
  sans: ["var(--font-manrope, 'Manrope')", 'system-ui', '-apple-system', 'sans-serif'],
  mono: ["var(--font-plex-mono, 'IBM Plex Mono')", "'Courier New'", 'monospace'],
}

export default {
  content: [
    './app/**/*.{ts,tsx}',
    './lib/**/*.{ts,tsx}',
    './content/**/*.mdx',
    './node_modules/fumadocs-ui/dist/**/*.js',
    '../../packages/brand/src/**/*.{ts,tsx}',
  ],
  darkMode: 'class',
  presets: [createPreset({ preset: fumadocsBrandPreset }), brandPreset as Partial<Config>],
  theme: { extend: { fontFamily: fonts } },
} satisfies Config
