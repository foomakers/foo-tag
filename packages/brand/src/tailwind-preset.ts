// Tailwind preset for the LearnnTag brand
// Consumers use: presets: [require('@learnn/brand/tailwind-preset')]

import type { Config } from 'tailwindcss'

const brandPreset: Partial<Config> = {
  theme: {
    extend: {
      colors: {
        'tag-primary': 'var(--tag-primary)',
        'tag-primary-fg': 'var(--tag-primary-fg)',
        'tag-secondary': 'var(--tag-secondary)',
        'tag-secondary-fg': 'var(--tag-secondary-fg)',
        'tag-bg': 'var(--tag-bg)',
        'tag-text': 'var(--tag-text)',
        'tag-muted': 'var(--tag-muted)',
        'tag-border': 'var(--tag-border)',
      },
      fontFamily: {
        sans: ['Manrope', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['IBM Plex Mono', 'Courier New', 'monospace'],
      },
      borderRadius: {
        tag: '1rem',
        'tag-lg': '1.5rem',
        'tag-xl': '2rem',
      },
      transitionTimingFunction: {
        elastic: 'cubic-bezier(0.34, 1.56, 0.64, 1)',
      },
    },
  },
}

export { brandPreset }
export default brandPreset
