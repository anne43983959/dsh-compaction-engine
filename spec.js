/**
 * Exact copies of the host's compaction capacity math.
 *
 * Source: @deepseek-ai/dsh-compaction-basic@0.2.2-rc.5 lib/index.js
 *   - resolveTargetPolicy():  line 94
 *   - resolveRetention():     line 149
 *   - resolveCompactSpec():   line 124
 *   - reservedCompletionTokens(): line 757
 *
 * The package exports only BasicCompactionEngine, so these functions cannot be
 * imported from the host. They are copied verbatim (minus deepFreeze) and must
 * stay in sync with the pinned version below. resolveExactSpec() returns null
 * when any input is unavailable: callers must render "statistics unavailable"
 * instead of estimating.
 */

export const SUPPORTED_BASIC_VERSION = '0.2.2-rc.5';

function resolveRetention(config, fallback) {
  if (config.retainTokens !== void 0) return { retainTokens: config.retainTokens };
  if (config.retainRatio !== void 0) return { retainRatio: config.retainRatio };
  return fallback;
}

export function resolveTargetPolicy(config, target) {
  const override = config.modelPolicies.find((policy) => policy.provider === target.provider && policy.model === target.model);
  const inheritedRetention = config.retainTokens === void 0 ? { retainRatio: config.retainRatio } : { retainTokens: config.retainTokens };
  return {
    target: { provider: target.provider, model: target.model },
    thresholdRatio: override?.thresholdRatio ?? config.thresholdRatio,
    headroomTokens: override?.headroomTokens ?? config.headroomTokens,
    ...resolveRetention(override ?? {}, inheritedRetention),
    summarizationProvider: override?.summarizationProvider ?? config.summarizationProvider,
    summarizationModel: override?.summarizationModel ?? config.summarizationModel,
    maxTokens: override?.maxTokens ?? config.maxTokens,
    compactionRetries: override?.compactionRetries ?? config.compactionRetries,
    maxOverflowRetries: override?.maxOverflowRetries ?? config.maxOverflowRetries,
  };
}

export function resolveCompactSpec(policy, contextWindow, reserved) {
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) throw new Error('contextWindow must be a positive integer');
  if (!Number.isInteger(reserved) || reserved < 0) throw new Error('reservedCompletionTokens must be a non-negative integer');
  const messageBudgetTokens = contextWindow - reserved;
  if (messageBudgetTokens <= 0) throw new Error('no message budget left in the context window');
  const pressureBudgetTokens = messageBudgetTokens - policy.headroomTokens;
  if (pressureBudgetTokens <= 0) throw new Error('no pressure budget left after headroom');
  const thresholdTokens = Math.floor(Math.min(contextWindow * policy.thresholdRatio, pressureBudgetTokens));
  const retainTokens = policy.retainTokens === void 0 ? Math.floor(messageBudgetTokens * policy.retainRatio) : policy.retainTokens;
  if (retainTokens >= thresholdTokens) throw new Error('retainTokens must be less than thresholdTokens');
  return {
    target: { ...policy.target },
    contextWindow,
    thresholdRatio: policy.thresholdRatio,
    thresholdTokens,
    retainTokens,
    headroomTokens: policy.headroomTokens,
    reservedCompletionTokens: reserved,
    messageBudgetTokens,
    pressureBudgetTokens,
  };
}

export function reservedCompletionTokens(header, defaultMaxTokens) {
  return header.config.maxTokens ?? defaultMaxTokens ?? 0;
}

/**
 * Resolve the exact pressure spec for the routed model behind this agent.
 * Returns null when the route, the model capacity, or the policy is unavailable.
 */
export async function resolveExactSpec(ctx, agent, config, signal) {
  try {
    const header = agent?.session?.requestHeader?.();
    const provider = header?.config?.provider;
    const model = header?.config?.model;
    if (typeof provider !== 'string' || provider.length === 0) return null;
    if (typeof model !== 'string' || model.length === 0) return null;
    const info = await ctx.llm.resolveModelInfo(provider, model, signal);
    const contextWindow = info?.context?.contextWindow;
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return null;
    const reserved = reservedCompletionTokens(header, info?.defaultMaxTokens);
    const policy = resolveTargetPolicy(config, { provider, model });
    const spec = resolveCompactSpec(policy, contextWindow, reserved);
    return { ...spec, provider, model };
  } catch {
    return null;
  }
}
