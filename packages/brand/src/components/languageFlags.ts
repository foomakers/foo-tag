// National flag artwork (30x20); not brand colors, so kept out of tsx token checks.
type Shape = { d: string; fill?: string; stroke?: string; strokeWidth?: number }

export const flags = {
  en: [
    { d: 'M0 0h30v20H0z', fill: '#012169' },
    { d: 'M0 0l30 20M0 20L30 0', stroke: 'white', strokeWidth: 4 },
    {
      d: 'M0 0l15 10h-2.4L0 1.6ZM30 20L15 10h2.4L30 18.4ZM0 20l15-10h2.4L2.4 20ZM30 0L15 10h-2.4L27.6 0Z',
      fill: '#c8102e',
    },
    { d: 'M15 0v20M0 10h30', stroke: 'white', strokeWidth: 7 },
    { d: 'M15 0v20M0 10h30', stroke: '#c8102e', strokeWidth: 4 },
  ],
  it: [
    { d: 'M0 0h10v20H0z', fill: '#009246' },
    { d: 'M20 0h10v20H20z', fill: '#ce2b37' },
  ],
  es: [
    { d: 'M0 0h30v20H0z', fill: '#aa151b' },
    { d: 'M0 5h30v10H0z', fill: '#f1bf00' },
  ],
  fr: [
    { d: 'M0 0h10v20H0z', fill: '#002654' },
    { d: 'M20 0h10v20H20z', fill: '#ed2939' },
  ],
  de: [
    { d: 'M0 0h30v20H0z', fill: '#ffce00' },
    { d: 'M0 0h30v13.33H0z', fill: '#d00' },
    { d: 'M0 0h30v6.67H0z', fill: 'black' },
  ],
} satisfies Record<string, Shape[]>
