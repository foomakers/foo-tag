'use client'

import { useEffect, useId, useState } from 'react'

/** Renders a Mermaid diagram client-side; the source stays readable until (or without) JS. */
export function Mermaid({ chart }: { chart: string }) {
  const id = `mermaid-${useId().replace(/:/g, '')}`
  const [svg, setSvg] = useState<string>()
  useEffect(() => {
    let live = true
    void import('mermaid')
      .then(async ({ default: mermaid }) => {
        const dark = document.documentElement.classList.contains('dark')
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: dark ? 'dark' : 'default',
        })
        const out = await mermaid.render(id, chart)
        if (live) setSvg(out.svg)
      })
      .catch(() => {
        // invalid chart or failed import: keep the source <pre> fallback
      })
    return () => {
      live = false
    }
  }, [chart, id])
  return svg ? (
    <div role='img' aria-label='Diagram' dangerouslySetInnerHTML={{ __html: svg }} />
  ) : (
    <pre>{chart}</pre>
  )
}
