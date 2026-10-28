export interface TriageInput {
  text: string
}

export type TriageDecision = { kind: 'answer' }

/**
 * Triage for this story always answers directly — no sandbox, no repository
 * grounding (those are later stories). Later triage branches hook in here.
 */
export function triage(_input: TriageInput): TriageDecision {
  return { kind: 'answer' }
}
