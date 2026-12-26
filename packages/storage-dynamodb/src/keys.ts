/**
 * Single-table key scheme (ADR-010). One partition per collection (`pk`), one item per
 * entity (`sk`). Integer ids/`seq` are zero-padded so `sk` order is numeric order.
 * No GSI: every read is a consistent `Get` or a consistent `Query` on one partition.
 */
export const pad = (n: number): string => String(n).padStart(12, '0')

export const unpad = (s: string): number => Number(s)

export const subscriptionKey = (provider: string): string => `SUBSCRIPTION#${provider}`

/** Collection partitions. */
export const P = {
  ops: 'OPS',
  audit: (id: number): string => `AUDIT#${pad(id)}`,
  keys: 'OPKEYS',
  /** Per call key: `RUN#<runId>` pointers and `LATEST`, each holding an operation id. */
  callKey: (key: string): string => `CALLKEY#${key}`,
  manifests: 'MANIFESTS',
  rawEvents: 'RAWEVENTS',
  refusals: 'REFUSALS',
  config: 'CONFIG',
  channelDefaults: 'CHANNEL_DEFAULTS',
  /** `ENV#<id>` items, `CLOUD#<id>` items, `NAME#<key>` locks and the org `DEFAULT`. */
  environments: 'ENVIRONMENTS',
  limits: 'BUDGET_LIMITS',
  tariffs: 'BUDGET_TARIFFS',
  providerCaps: 'BUDGET_PROVIDER_CAPS',
  capAlerts: 'BUDGET_CAP_ALERTS',
  budgetSettlements: 'BUDGET_SETTLEMENTS',
  ledger: (scope: string): string => `LEDGER#${scope}`,
  blocks: 'BLOCKS',
  blockActive: 'BLOCK_ACTIVE',
  queue: 'QUEUE',
  starting: 'STARTING',
  unconfirmed: 'UNCONFIRMED',
  jobRefusals: 'JOB_REFUSALS',
  admission: 'ADMISSION',
  pilotJobs: 'PILOT_JOBS',
  pilotSkills: 'PILOT_SKILLS',
  pilotMentions: 'PILOT_MENTIONS',
  pilotAnswers: 'PILOT_ANSWERS',
  timings: 'TIMINGS',
  threadRuns: 'THREAD_RUNS',
  inputs: 'INPUTS',
  inputHistory: 'INPUT_HISTORY',
  threadFollows: 'THREAD_FOLLOWS',
  threadSettings: 'THREAD_SETTINGS',
  inputIndex: 'INPUT_INDEX',
  pending: 'PENDING',
  pendingTail: 'PENDING_TAIL',
  deliveries: 'DELIVERIES',
  participants: 'PARTICIPANTS',
  allowlist: 'ALLOWLIST',
  allowSeeds: 'ALLOW_SEEDS',
  consoleUsers: 'CONSOLE_USERS',
  consoleSessions: 'CONSOLE_SESSIONS',
  identityUsers: 'IDLINK_USERS',
  identityAccounts: 'IDLINK_ACCOUNTS',
  identityRedeemed: 'IDLINK_REDEEMED',
  orgRoles: 'ORG_ROLES',
  questions: 'QUESTIONS',
  questionOpen: 'QUESTION_OPEN',
  answers: (id: number): string => `QANSWERS#${pad(id)}`,
  published: 'PUBLISHED',
  collaborative: 'COLLABORATIVE',
  proxyAudit: 'PROXY_AUDIT',
  modelAudit: 'MODEL_AUDIT',
  egressDenials: 'EGRESS_DENIALS',
  runCheckpoints: 'RUN_CHECKPOINTS',
  threadSandboxes: 'THREAD_SANDBOXES',
  patches: 'PATCHES',
  connState: 'CONN_STATE',
  connQueue: 'CONN_QUEUE',
  connRunning: 'CONN_RUNNING',
  connAudit: 'CONN_AUDIT',
  channelTrackers: 'CHANNEL_TRACKERS',
  tgThreads: 'TG_THREADS',
  tgUpdates: 'TG_UPDATES',
  tgState: 'TG_STATE',
  tgQuestions: 'TG_QUESTIONS',
} as const
