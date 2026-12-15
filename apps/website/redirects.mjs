/** Short and legacy URLs → docs pages (path-level; the browser keeps anchors). */
export const redirects = [
  { source: '/docs/runbooks/deploy', destination: '/docs/operations/deploy', permanent: true },
  {
    source: '/docs/runbooks/onboarding',
    destination: '/docs/operations/onboarding',
    permanent: true,
  },
  { source: '/docs/adr', destination: '/docs/reference/decisions', permanent: true },
]
