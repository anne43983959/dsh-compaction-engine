// Budget math aligned with @deepseek-ai/dsh-compaction-basic@0.4.0-rc.2 src/output-cap.ts and src/summarizer.ts.
// The official package only exports the class from its package root, so the pure formulas are mirrored here.
// Oracle tests in tests/ compare these functions against the formulas read from the pinned rc2 source.

/** Exact rc2 frameSummary preamble (before the summary blocks) used to price a candidate checkpoint. */
export const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Do not acknowledge this checkpoint: respond to the messages that follow it, or, when none follow, continue the task from the next steps in <compacted-summary>.';

/** Largest part of the room held back for estimate error. */
export const MARGIN_TOKENS = 32768;
/** The margin is one part in this many of the room, up to MARGIN_TOKENS. */
export const MARGIN_ROOM_SHARE = 4;

/** Output cap for one summary request (rc2 fittedOutputCap). */
export function fittedOutputCap(maxTokens, contextWindow, inputTokens) {
  const room = contextWindow - inputTokens;
  return Math.min(maxTokens, Math.floor(room - Math.min(MARGIN_TOKENS, room / MARGIN_ROOM_SHARE)));
}

/** Largest input whose fittedOutputCap still reaches a minimum output (rc2 inputBudget). */
export function inputBudget(minSummaryTokens, contextWindow) {
  const room = minSummaryTokens <= MARGIN_TOKENS * (MARGIN_ROOM_SHARE - 1)
    ? Math.ceil(minSummaryTokens * MARGIN_ROOM_SHARE / (MARGIN_ROOM_SHARE - 1))
    : minSummaryTokens + MARGIN_TOKENS;
  return contextWindow - room;
}

/**
 * rc2 compactPressure checkpoint room: thresholdTokens - (totalTokens - shadowedTokens).
 * Only meaningful for automatic pressure; manual/overflow compactions have no checkpointLimitTokens.
 */
export function pressureCheckpointLimit({ contextWindow, thresholdRatio, headroomTokens, totalTokens, shadowedTokens }) {
  const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, contextWindow - headroomTokens));
  return shadowedTokens - Math.max(0, totalTokens - thresholdTokens);
}

/** Message price of one text block list using the host token-meter estimator (estimateContent + ROLE_OVERHEAD). */
export function instructionTokens(estimate, instruction) {
  return estimate.estimateContent([{ type: 'text', text: instruction }]) + estimate.ROLE_OVERHEAD;
}

/** Message price of an extra user message (used by the bounded external review call). */
export function userMessageTokens(estimate, text) {
  return estimate.estimateContent([{ type: 'text', text }]) + estimate.ROLE_OVERHEAD;
}

/**
 * Decide how much deterministic optional enrichment fits inside a conservative budget.
 * candidates are ordered richest -> leanest; each has { level, blocks, tokens } where tokens is the
 * estimated framed checkpoint price. Returns the richest candidate whose tokens stay below the limit.
 * When shadowedTokens is unknown or the estimate is unavailable the richest candidate is kept
 * (the host still enforces its own shrink check).
 */
export function selectWithinBudget(candidates, shadowedTokens) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  if (list.length === 0) return undefined;
  // Any finite number is a real budget bound, including zero/negative pressure room (then even bare is over budget).
  const limit = typeof shadowedTokens === 'number' && Number.isFinite(shadowedTokens) ? shadowedTokens : undefined;
  if (limit === undefined) return { ...list[0], shed: false, limitTokens: null };
  for (const candidate of list) {
    if (!Number.isFinite(candidate.tokens) || candidate.tokens < limit) return { ...candidate, shed: candidate !== list[0], limitTokens: limit };
  }
  const leanest = list[list.length - 1];
  return { ...leanest, shed: true, overBudget: true, limitTokens: limit };
}
