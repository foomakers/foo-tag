const base = require('@learnn/eslint-config/eslint.config.cjs')

module.exports = [{ ignores: ['dist/**', 'playwright/.cache/**', 'test-results/**'] }, ...base]
