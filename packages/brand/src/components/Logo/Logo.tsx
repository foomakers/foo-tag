export type LogoVariant = 'favicon' | 'navbar' | 'full'

export interface LogoProps {
  variant?: LogoVariant
  /** rendered height in px; width follows the variant's aspect ratio */
  size?: number
  className?: string
}

// Tag-shaped speech bubble: tag outline, eyelet, a message and an indented reply (one path, even-odd).
const MARK =
  'M26 10H50Q56 10 56 16V48Q56 54 50 54H26Q23 54 21 51.5L9.5 35Q7.5 32 9.5 29L21 12.5Q23 10 26 10ZM25 32A4 4 0 1 0 17 32A4 4 0 1 0 25 32ZM33.5 21H46.5A2.5 2.5 0 0 1 46.5 26H33.5A2.5 2.5 0 0 1 33.5 21ZM37.5 37H44.5A2.5 2.5 0 0 1 44.5 42H37.5A2.5 2.5 0 0 1 37.5 37Z'

// viewBox [w, h], mark scale, wordmark x/y/font-size/letter-spacing (mirrors packages/brand/public/*.svg)
const LAYOUT = {
  favicon: { w: 64, h: 64, scale: 1 },
  navbar: { w: 212, h: 40, scale: 0.625, text: { x: 46, y: 29, size: 26, spacing: -0.5 } },
  full: { w: 480, h: 96, scale: 1.5, text: { x: 108, y: 68, size: 58, spacing: -1.5 } },
} as const

export function Logo({ variant = 'navbar', size, className = '' }: LogoProps) {
  const l = LAYOUT[variant]
  const text = 'text' in l ? l.text : null
  const height = size ?? l.h
  const width = Math.round((height * l.w) / l.h)

  return (
    <svg
      xmlns='http://www.w3.org/2000/svg'
      viewBox={`0 0 ${l.w} ${l.h}`}
      width={width}
      height={height}
      role='img'
      aria-label='LearnnTag'
      className={`tag-logo ${className}`.trim()}>
      <g transform={`scale(${l.scale})`}>
        <path
          data-logo-mark=''
          className='tag-logo-mark'
          d={MARK}
          fill='var(--tag-primary)'
          fillRule='evenodd'
        />
      </g>
      {text && (
        <text
          x={text.x}
          y={text.y}
          fontSize={text.size}
          fontWeight={800}
          letterSpacing={text.spacing}
          fill='var(--tag-text)'
          style={{ fontFamily: 'var(--font-sans)' }}>
          Learnn<tspan fill='var(--tag-primary)'>Tag</tspan>
        </text>
      )}
    </svg>
  )
}
