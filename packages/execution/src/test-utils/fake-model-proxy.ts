import { piModel } from '../model-proxy/pi-model.js'
import { modelSocketPath, type RunModelProxy } from '../model-proxy/run.js'
import type { RunEgressProxy } from '../egress-proxy/socket.js'
import type { RunConnectorProxy } from '../sandbox-connectors/socket.js'
import { fakeProxySockets } from './fake-pi-rpc.js'

export const fakeEgressSocket = {
  hostPath: '/host/egress.sock',
  containerPath: '/run/egress-proxy.sock',
}

/** The provider mounts one leased socket per role. */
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
  const connectorProxy: RunConnectorProxy = {
    open: async () => ({
      token: 'fake-connector-capability',
      uncertain: async () => [],
      socket: credential!,
      activate() {},
      async close() {},
    }),
  }
  const egressProxy: RunEgressProxy = {
    open: async () => ({ socket: fakeEgressSocket, activate() {}, async close() {} }),
  }
  return { connectorProxy, modelProxy, egressProxy }
}
