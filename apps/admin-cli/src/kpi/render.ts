import { aggregate } from './aggregate.js'
import type { ReadPorts } from '../ports.js'

export const KPI_UNAVAILABLE = 'Pilot KPIs: unavailable'

export async function renderPilotKpis(ports: ReadPorts): Promise<string> {
  try {
    const kpi = await aggregate(ports)
    function timing(label: string, key: keyof typeof kpi.latency, target: number) {
      const { ms, n, low } = kpi.latency[key]
      const value = ms === null ? '' : `${ms / 1000} s, `
      return `${label} p95: ${value}n=${n}${low ? ', low sample' : ''} (target <=${target} s)`
    }
    const rate =
      kpi.triagePercent === null
        ? 'n=0'
        : `${Number(kpi.triagePercent.toFixed(2))}% (n=${kpi.mentions})`
    return [
      'Pilot KPIs',
      `Jobs completed: ${kpi.jobs} (target >=15)`,
      `Distinct repository skills: ${kpi.skills} (target >=3)`,
      `Triage rate: ${rate} (target >=30%)`,
      `Collaborative refinements: ${kpi.refinements} (target >=5)`,
      timing('First reaction', 'reaction', 3),
      timing('First progress', 'progress', 15),
      timing('Job-start-ready', 'ready', 60),
    ].join('\n')
  } catch {
    return KPI_UNAVAILABLE
  }
}
