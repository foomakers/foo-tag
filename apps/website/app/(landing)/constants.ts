export const GITHUB_URL = 'https://github.com/learnn-com/learnn-tag'

export const SECTIONS = ['hero', 'what', 'how-it-works', 'security', 'status', 'cta'] as const

export const CTAS = { start: '/docs/getting-started', github: GITHUB_URL } as const

export const META = {
  title: 'Refine work with your team, in a Slack thread',
  description:
    'LearnnTag is a Slack-native agent: mention it in a channel bound to a repository and the team refines the work together in the thread, while the agent runs the repository skills in an isolated sandbox.',
}

export const HERO = {
  claim: 'Refine work with your team, in a Slack thread.',
  sub: 'Mention the bot in a channel bound to a repository. The agent runs that repository’s skills in an isolated sandbox; everyone steers it in the thread.',
  start: 'Read the docs',
  github: 'GitHub',
}

export const WHAT = {
  title: 'What it does',
  points: [
    {
      title: 'Together, not alone',
      body: 'Several people steer the same agent session in one thread, instead of one laptop and a pasted result.',
    },
    {
      title: 'Your repository’s skills',
      body: 'Skills load from the bound repository, so the agent follows the rules your team already wrote.',
    },
    {
      title: 'Results where they belong',
      body: 'Refined stories land on the issue in Linear or GitHub Issues, linked to the thread.',
    },
  ],
}

export const HOW = {
  title: 'How it works in a Slack thread',
  steps: [
    { name: 'Mention', body: 'Tag the bot in the repository channel. It reacts within seconds.' },
    { name: 'Triage', body: 'Simple questions get an answer; repository work opens a job.' },
    {
      name: 'Sandbox',
      body: 'The job clones the repository at a fixed commit and loads its skills.',
    },
    { name: 'Thread', body: 'The team adds context, answers questions, reviews the draft.' },
    { name: 'Write back', body: 'The result is written to the tracker, recorded before the call.' },
  ],
  thread: [
    { who: 'Giulia', text: '@LearnnTag refine the onboarding checklist story' },
    { who: 'LearnnTag', text: 'Job opened. Draft with 4 acceptance criteria: please review.' },
    { who: 'Marco', text: 'Add the case where the invite has expired.' },
    { who: 'LearnnTag', text: 'Added. Issue updated and linked to this thread.' },
  ],
  caption: 'An example refinement thread',
}

export const SECURITY = {
  title: 'Safe by construction',
  points: [
    { title: 'No network', body: 'The sandbox has loopback only: direct connections fail.' },
    { title: 'No secrets', body: 'API keys live only in the service, never in the sandbox.' },
    {
      title: 'Credential proxy',
      body: 'Tools are reached through a proxy that enforces per-skill and per-user grants.',
    },
    {
      title: 'Recorded writes',
      body: 'Every external write is logged before it happens; uncertain ones wait for an admin.',
    },
  ],
  more: 'Read the security model',
  href: '/docs/concepts/security',
}

export const STATUS = {
  title: 'Status and pricing',
  items: [
    {
      title: 'Free',
      body: 'No pricing: an internal tool at Learnn, self-hosted on your own host.',
    },
    {
      title: 'Proof of concept',
      body: 'Increment 1. Expect rough edges and breaking changes; no SLA.',
    },
    {
      title: 'Slack, Linear, GitHub',
      body: 'Linear and GitHub Issues connectors today; read-only code access, no pull requests yet.',
    },
  ],
  more: 'Product overview',
  href: '/docs/reference/product',
}

export const CTA = {
  title: 'Start in the docs',
  body: 'Use it in a channel, or run your own instance.',
  links: [
    { label: 'Use it in Slack', href: '/docs/getting-started/slack' },
    { label: 'Run it', href: '/docs/operations/deploy' },
    { label: 'Onboard a repository', href: '/docs/operations/onboarding' },
  ],
  github: 'GitHub',
}
