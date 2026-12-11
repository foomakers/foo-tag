import type { RunModelProxy } from '../model-proxy/run.js'

export const fakeModelProxy: RunModelProxy = {
  async open() {
    return {
      model: 'claude',
      token: 'fake-capability',
      socket: { hostPath: '/run/model.sock', containerPath: '/run/model-proxy.sock' },
      activate() {},
      async close() {},
    }
  },
}
