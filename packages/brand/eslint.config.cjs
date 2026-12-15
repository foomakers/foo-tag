const base = require('@learnn/eslint-config/eslint.config.cjs')

module.exports = [{ ignores: ['playwright/.cache/**', 'test-results/**'] }, ...base]
