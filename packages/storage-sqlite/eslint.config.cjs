// Shared flat config plus type-aware rules (no-floating-promises) on production sources.
module.exports = [
  ...require('@learnn/eslint-config/eslint.config.cjs'),
  require('@learnn/eslint-config/type-aware.cjs')(__dirname),
]
