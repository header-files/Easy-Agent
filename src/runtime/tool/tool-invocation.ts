/** Durable external invocation facts; absence of a result does not classify outcome. */
export type ToolInvocationPhase = 'prepared' | 'dispatching' | 'finished';
export type ToolInvocationOutcome = 'not_invoked' | 'confirmed' | 'outcome_unknown';
