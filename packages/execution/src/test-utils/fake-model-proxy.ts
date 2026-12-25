import { piModel } from '../model-proxy/pi-model.js'
import { modelSocketPath, type RunModelProxy } from '../model-proxy/run.js'
import { fakeProxySockets } from './fake-pi-rpc.js'

/** The provider adds the leased model socket to the credential mount. */
export function fakeProviderProxies([credential, model] = fakeProxySockets) {
  const modelProxy: RunModelProxy = {
    async open() {
      return {
        model: 'claude',
        pi: piModel(),
        token: 'fake-capability',
        socket: { hostPath: model!.hostPath, containerPath: modelSocketPath },
        activate() {},
        async close() {},
      }
    },
  }
  return { sockets: [credential!], modelProxy }
}
