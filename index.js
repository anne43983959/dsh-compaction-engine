// dsh-compaction-engine-040: PTC-only routed prompt + rc2 replay-only ptc-v3 enhancements on 040 Basic.
import { resolveHostModules } from './lib/resolve-host.js';
import { routeSummaryPrompt, resolveRoutingRoot, BUNDLED_ROUTING_ROOT } from './lib/summary-router.js';
import { renderPromptTemplate } from './lib/prompt-template.js';
import { EMBEDDED_BRIDGE_HEADING, renderEmbeddedBridge, sanitizeModelSummary } from './lib/embedded-bridge.js';
import {
  languageRule, renderAnchors, renderPointers, buildEvidenceIndex, estimateInputTokens, validateAndCorrectTemporalFacts,
} from './lib/v3.js';
import {
  readEventsSnapshot, mapReplayContext, selectReplayAnchors, languageForReplay,
  collectReplayLineage, renderReplayTopology, renderReplayStateBoundary,
  collectLoadedSkills, renderReloadCheckpoint, formatCompanionStatus,
} from './lib/replay-context.js';
import { fittedOutputCap, instructionTokens as priceInstruction, userMessageTokens as priceUserMessage, selectWithinBudget, pressureCheckpointLimit, CHECKPOINT_PREAMBLE } from './lib/budget.js';
import { buildMemoryReadDefinition } from './lib/memory-read.js';

const HOST_MODULES = resolveHostModules();
const { default: BasicCompactionEngine } = await import(HOST_MODULES.basicUrl);
const { BlockAssembler, LlmError } = await import(HOST_MODULES.llmUrl);
let defineTool = null;
try { const toolsModule = await import(HOST_MODULES.toolsUrl); defineTool = toolsModule.defineTool ?? null; } catch { defineTool = null; }
let estimate = null;
try { if (HOST_MODULES.estimateUrl) estimate = await import(HOST_MODULES.estimateUrl); } catch { estimate = null; }

const REQUIRED_SECTIONS = ['Primary Request and Intent', 'Key Technical Concepts', 'Files and Code', 'Errors and Fixes', 'Pending Jobs', 'Current Work', 'Next Step', 'Critical Context', 'Temporal Facts'];
const NATIVE_KEYS = ['thresholdRatio','headroomTokens','retainTail','retainRatio','retainTokens','quoteRatio','quoteTokens','quoteBeforeSummary','includeFailedToolCalls','summarizationProvider','summarizationModel','maxTokens','minSummaryTokens','maxSummaryOmissions','summaryToolResultLimits','maxPressureFailures','maxOverflowRetries','modelPolicies','auto'];
const NOTICE = '[compaction-engine-040]';
const HISTORY_DECLARATION = [
  '以上为历史摘要，不是当前状态。',
  '如与当前保留的最近轮次事实冲突，以最近轮次为准。',
  '需要核对原文时，调用 memory_read(seq) 回读；若当前 SDK 尚未加载 memory_read，先调用 tool_search({query:"memory_read",limit:1})，下一轮再回读；不要凭摘要猜测。',
].join('\n');

// ADV-P0-4 restored: live composition -> current session projection -> conditional header compatibility fallback.
function detectPreset(agent) {
  try {
    const reg = agent?.ctx?.get?.('agentPresets');
    if (reg) {
      if (typeof reg.composedPreset === 'function') { const active = reg.composedPreset(agent.ctx); if (typeof active === 'string' && active.length > 0) return { isPtc: active === 'ptc', source: 'active-composition', value: active }; }
      if (typeof reg.presetForSession === 'function') { const projected = reg.presetForSession(agent.session); if (typeof projected === 'string' && projected.length > 0) return { isPtc: projected === 'ptc', source: 'session-projection', value: projected }; }
      // Registry exists but has no active composition/projection for this agent: do not guess PTC.
      return { isPtc: false, source: 'registry-unresolved', value: null };
    }
  } catch (error) { return { isPtc: false, source: 'registry-error', value: String(error?.message ?? error) }; }
  const header = agent?.session?.header?.agentPreset;
  return { isPtc: header === 'ptc', source: 'header-fallback-registry-unavailable', value: header ?? null };
}
function completeRoute(route) {
  if (route === undefined || route === null) return undefined;
  const p = route.provider, m = route.model;
  return typeof p === 'string' && p.length > 0 && typeof m === 'string' && m.length > 0 ? { provider: p, model: m } : undefined;
}
function textOfSummary(summary) { return (Array.isArray(summary) ? summary : []).filter(b => b?.type === 'text').map(b => b.text).join('\n'); }
function loadConfig(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('compaction-engine-040 config must be object');
  const native = {}; for (const k of NATIVE_KEYS) if (Object.prototype.hasOwnProperty.call(raw, k)) native[k] = raw[k];
  const sr = raw.summaryRouting ?? {};
  const ptc = raw.ptc ?? {};
  if (typeof sr !== 'object' || Array.isArray(sr)) throw new TypeError('summaryRouting must be object');
  if (typeof ptc !== 'object' || Array.isArray(ptc)) throw new TypeError('ptc must be object');
  const dir = sr.dir ?? '';
  const max = sr.maxPromptBytes ?? 65536;
  if (typeof dir !== 'string') throw new TypeError('summaryRouting.dir must be string');
  if (!Number.isInteger(max) || max < 1) throw new TypeError('summaryRouting.maxPromptBytes must be positive integer');
  if (ptc.reviewPass !== undefined && typeof ptc.reviewPass !== 'boolean') throw new TypeError('ptc.reviewPass must be boolean');
  if (ptc.bridge !== undefined && ptc.bridge !== 'embedded' && ptc.bridge !== 'off') throw new TypeError("ptc.bridge must be 'embedded' or 'off'");
  return { native, ext: { summaryRouting: { dir, maxPromptBytes: max }, ptc: { reviewPass: ptc.reviewPass !== false, bridge: ptc.bridge ?? 'embedded' } } };
}
function policyFor(config, target) {
  const o = target === undefined ? undefined : (config?.modelPolicies ?? []).find(p => p.provider === target.provider && p.model === target.model);
  return {
    summarizationProvider: o?.summarizationProvider ?? config?.summarizationProvider ?? '',
    summarizationModel: o?.summarizationModel ?? config?.summarizationModel ?? '',
    maxTokens: o?.maxTokens ?? config?.maxTokens,
    minSummaryTokens: o?.minSummaryTokens ?? config?.minSummaryTokens,
  };
}
// ADV-P0-3: use the official registered projection, never BASIC's private promise.
function answeredRoute(session) {
  try {
    const state = session?.readonlyView?.()?.getState?.('compactionAnsweredRoute');
    if (!state) return undefined;
    if (state.registered === false || state.error || state.meta?.registered === false || state.meta?.error) return undefined;
    // rc2 SessionProjection getState returns an entry whose value field is the folded state.
    return completeRoute(state.value);
  } catch { return undefined; }
}
function explicitWriter(policy) { return policy.summarizationProvider && policy.summarizationModel ? { provider: policy.summarizationProvider, model: policy.summarizationModel } : undefined; }
// Two layers: policy is resolved for the conversation route; writer may be its explicit summary target.
function summarizeTarget(agent, config) {
  const answered = answeredRoute(agent?.session);
  const conversation = answered ?? completeRoute(agent?.session?.requestHeader?.()?.config) ?? completeRoute(agent?.options);
  const policy = policyFor(config, conversation);
  const configured = explicitWriter(policy);
  return { target: configured ?? conversation, explicit: configured !== undefined, policyTarget: conversation, writerTarget: configured ?? conversation, policy, targetSource: configured ? 'configured-summary' : (answered ? 'answered-route' : 'fallback-route') };
}
function selectedTarget(agent) { return completeRoute(agent?.model?.current?.()); }
function finishError(finish) {
  if (finish === undefined || finish === null) return undefined;
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    if (typeof LlmError.fromFailure === 'function') return LlmError.fromFailure(finish.failure);
    return new LlmError(finish.failure?.message ?? 'summarization failed', finish.failure?.code, finish.failure);
  }
  if (finish.kind === 'max-tokens') { const e = new Error('summarization truncated at the token cap (incomplete checkpoint)'); e.code = 'MAX_TOKENS'; return e; }
  return undefined;
}
function summaryBlocks(blocks) {
  const list = Array.isArray(blocks) ? blocks : [];
  if (list.some(b => b?.type === 'image')) throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT');
  return list.filter(b => b?.type === 'text');
}
function auditDraft(result, replay) {
  const text = textOfSummary(result.summary), findings = [];
  for (const section of REQUIRED_SECTIONS) if (!text.includes('## ' + section)) findings.push({ code: 'missing_section', detail: section });
  if (text.includes('## Temporal Facts')) {
    const fc = validateAndCorrectTemporalFacts(text, { messages: replay.mapped.map(item => item.message) }, replay.messageIndex, replay.scopedSession);
    for (const c of fc.corrections) findings.push({ code: 'source_corrected', detail: c });
    for (const u of fc.unverified) findings.push({ code: 'unverified_fact', detail: u });
    if (Number(fc.verifiedState ?? 0) === 0) findings.push({ code: 'no_verified_state_fact', detail: 'Temporal Facts has no state fact with a matching assistant/tool source' });
  }
  return { findings };
}
function composeSuffix({ skills, companion, evidenceIndex, stateBoundary, audit, includeCompanion = true, includeEvidence = true }) {
  const parts = ['', '## Loaded Skills', skills.map(n => '- ' + n).join('\n') || '- (none)', '', renderReloadCheckpoint(skills)];
  if (includeCompanion) parts.push('', '## Companion Status', formatCompanionStatus(companion));
  if (includeEvidence && evidenceIndex) parts.push('', evidenceIndex);
  parts.push('', '## Historical Declaration', HISTORY_DECLARATION);
  if (stateBoundary) parts.push('', stateBoundary);
  if (audit) parts.push('', audit);
  return parts.join('\n');
}
function composeAudit(factAudit, reviewFindings) {
  const lines = [];
  if (factAudit) { const list = String(factAudit).split('\n'); if (list[0] === '## Fact Audit') list.shift(); lines.push(...list); }
  for (const finding of reviewFindings ?? []) lines.push('- review: ' + finding.code + ': ' + finding.detail);
  return lines.length > 0 ? ['## Fact Audit', ...lines].join('\n') : '';
}

export default class CompactionEngine040 extends BasicCompactionEngine {
  static inject = [...BasicCompactionEngine.inject, 'tools'];
  constructor(ctx, rawConfig = {}) {
    const { native, ext } = loadConfig(rawConfig);
    super(ctx, native);
    this.engineOptions = Object.freeze({ summaryRouting: Object.freeze({ ...ext.summaryRouting }), ptc: Object.freeze({ ...ext.ptc }) });
    this.memoryReadDisposer = undefined;
    this.memoryReadRegistered = false;
    this.registerMemoryRead();
    console.error(NOTICE + ' active: PTC-only routed prompts; rc2 host ' + (HOST_MODULES.runtimeVersion ?? '?') + '; base ' + (HOST_MODULES.basicVersion ?? '?'));
  }
  registerMemoryRead() {
    if (typeof defineTool !== 'function') { console.error(NOTICE + ' memory_read not registered: defineTool unavailable'); return; }
    let tools;
    try { tools = this.ctx.get?.('tools') ?? this.ctx.tools; } catch { tools = this.ctx.tools; }
    if (tools === undefined || tools === null) { console.error(NOTICE + ' memory_read not registered: tools service unavailable'); return; }
    try {
      const existing = typeof tools.getRegistration === 'function' ? tools.getRegistration('memory_read') : tools.get?.('memory_read');
      if (existing !== undefined) { console.error(NOTICE + ' memory_read already registered; engine keeps the existing tool'); return; }
      const dispose = tools.register(buildMemoryReadDefinition(defineTool));
      this.memoryReadDisposer = dispose;
      this.memoryReadRegistered = true;
      try { this.ctx.on?.('dispose', dispose); } catch { /* disposal best-effort; the tools service also owns its effect */ }
      console.error(NOTICE + ' memory_read registered (bounded conversation events only)');
    } catch (error) {
      console.error(NOTICE + ' memory_read registration skipped: ' + String(error?.message ?? error));
    }
  }
  async resolveRoute(target, signal, agentId = '') {
    const root = resolveRoutingRoot({ configuredDir: this.engineOptions.summaryRouting.dir, env: process.env, bundledRoot: BUNDLED_ROUTING_ROOT });
    let displayName = null, lookupError = null;
    try {
      const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal);
      if (info && typeof info.name === 'string' && info.name.length > 0) displayName = info.name; else lookupError = new Error('model display name unavailable');
    } catch (error) { lookupError = error; }
    const route = routeSummaryPrompt({ root, target, displayName, lookupError, maxPromptBytes: this.engineOptions.summaryRouting.maxPromptBytes });
    const rec = { at: new Date().toISOString(), agentId: String(agentId), target: { provider: target.provider, model: target.model }, displayName: route.displayName, stage: route.stage, routeKey: route.routeKey ?? null, profile: route.profile, promptFile: route.promptFile, promptSha256: route.promptSha256, manifestVersion: route.manifestVersion, tableVersion: route.tableVersion, unroutedReason: route.unroutedReason ?? null, freshRead: true };
    this.ctx.logger?.info?.(NOTICE + ' summary prompt route ' + JSON.stringify(rec));
    return route;
  }
  async callModel(messages, agent, target, signal, tools, policy = {}, budgetInputTokens = null) {
    const assembler = new BlockAssembler();
    const configuredMax = policy.maxTokens ?? this.config?.maxTokens;
    const minSummaryTokens = policy.minSummaryTokens ?? this.config?.minSummaryTokens ?? 1;
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal);
    let maxTokens = configuredMax;
    if (info?.context !== undefined) {
      const contextWindow = info.context?.contextWindow;
      if (!Number.isInteger(contextWindow) || contextWindow <= 0) throw new Error('compaction-engine-040: host returned invalid contextWindow for ' + target.provider + '/' + target.model);
      if (!Number.isFinite(budgetInputTokens)) throw new Error('compaction-engine-040: missing input token estimate for summarization budget');
      maxTokens = fittedOutputCap(configuredMax, contextWindow, budgetInputTokens);
      if (maxTokens < minSummaryTokens) {
        // Same conservative degradation channel as rc2 official size failures: the host outer loop sees
        // LlmError(CONTEXT_WINDOW_EXCEEDED), halves its own prepared input budget, then shortens tool results
        // and omits oldest messages before retrying.
        throw new LlmError('summarization input of about ' + budgetInputTokens + ' tokens leaves fewer than ' + minSummaryTokens + ' output tokens in the ' + contextWindow + '-token context window of ' + target.provider + '/' + target.model, 'CONTEXT_WINDOW_EXCEEDED');
      }
    }
    let reasoningEffort;
    try {
      const routed = agent?.session?.requestHeader?.()?.config;
      const routedEffort = routed !== undefined && routed.provider === target.provider && routed.model === target.model ? routed.reasoningEffort : undefined;
      if (routedEffort !== undefined && info?.reasoning?.efforts?.some(effort => effort.id === routedEffort) === true) reasoningEffort = routedEffort;
    } catch { reasoningEffort = undefined; }
    const options = {
      provider: target.provider, model: target.model, messages,
      ...(tools === undefined ? {} : { tools: [...tools] }),
      toolHistory: agent?.session?.toolHistory?.(),
      maxTokens,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      sessionId: agent?.session?.id,
      purpose: 'compaction',
      ...(signal === undefined ? {} : { signal }),
    };
    for await (const chunk of this.ctx.llm.stream(options)) assembler.push(chunk);
    const error = finishError(assembler.finish); if (error !== undefined) throw error;
    const rawOutput = assembler.blocks(); const summary = summaryBlocks(rawOutput);
    if (!summary.some(b => b.text.trim().length > 0)) throw new Error('summarization produced no text summary content');
    return { summary, rawOutput, llmStreamCall: true, provider: options.provider, model: options.model, ...(Number.isFinite(options.maxTokens) ? { maxTokens: options.maxTokens } : {}), ...(assembler.usage === undefined ? {} : { usage: assembler.usage }) };
  }
  async readToolInventory(agent) {
    try {
      let tools;
      try { tools = this.ctx.get?.('tools') ?? this.ctx.tools; } catch { tools = this.ctx.tools; }
      if (tools === undefined || tools === null) return { available: false, reason: 'no tools service' };
      const definition = typeof tools.getRegistration === 'function' ? tools.getRegistration('tool_inventory', agent) : tools.get?.('tool_inventory', agent);
      if (definition === undefined) return { available: false, reason: 'tool_inventory not installed' };
      if (typeof definition.execute !== 'function') return { available: false, reason: 'tool_inventory is not executable' };
      const value = await definition.execute({}, { agent, signal: new AbortController().signal });
      return { available: true, value };
    } catch (error) { return { available: false, reason: String(error?.message ?? error) }; }
  }
  companionStatus(inventory) {
    if (inventory?.available === false) return { toolInventory: 'unavailable', reason: inventory.reason };
    if (inventory?.available === true) {
      const value = inventory.value ?? {};
      return { toolInventory: 'available', selected: Array.isArray(value.selected) ? value.selected : [], required: Array.isArray(value.required) ? value.required : [], capacity: value.capacity, headroom: value.headroom, autoUnloadMax: value.autoUnloadMax, exceptionLatched: value.exceptionLatched };
    }
    return { toolInventory: 'unavailable', reason: 'tool inventory not queried' };
  }
  shadowedTokensFor(replay, agent, header = undefined) {
    try {
      const measurement = header === undefined ? this.ctx.tokenMeter?.measure?.(agent?.session) : this.ctx.tokenMeter?.measure?.(agent?.session, header);
      const nodes = measurement?.nodes;
      if (!Array.isArray(nodes)) return undefined;
      const bySeq = new Map(nodes.filter(node => node && Number.isInteger(node.seq)).map(node => [node.seq, Number(node.tokens) || 0]));
      let sum = 0; let counted = 0;
      for (const item of replay.mapped) {
        if (item.message?.role === 'system') continue;
        if (!bySeq.has(item.seq)) continue;
        sum += bySeq.get(item.seq); counted += 1;
      }
      return counted > 0 ? sum : undefined;
    } catch { return undefined; }
  }
  estimateFramedTokens(blocks) {
    const textBlocks = (Array.isArray(blocks) ? blocks : []).filter(b => b?.type === 'text').map(b => ({ type: 'text', text: String(b.text ?? '') }));
    // Summary-only official frameSummary shape (no <recent-messages>): preamble+open tag, summary blocks, close tag.
    const content = [
      { type: 'text', text: CHECKPOINT_PREAMBLE + '\n\n<compacted-summary>' },
      ...textBlocks,
      { type: 'text', text: '</compacted-summary>' },
    ];
    const synthetic = { role: 'user', content };
    try {
      if (typeof this.ctx?.tokenMeter?.estimateMessage === 'function') return this.ctx.tokenMeter.estimateMessage(synthetic);
    } catch { /* fall through to the same host heuristic module */ }
    try {
      if (typeof estimate?.estimateMessage === 'function') return estimate.estimateMessage(synthetic);
    } catch { /* fall through */ }
    try {
      if (typeof estimate?.estimateContent === 'function') return estimate.estimateContent(content) + estimate.ROLE_OVERHEAD;
    } catch { /* fall through */ }
    try { return estimateInputTokens([{ content }]) + 4; } catch { return Number.NaN; }
  }
  async checkpointBudgetFor(replay, agent, policyTarget = undefined) {
    const header = agent?.session?.requestHeader?.();
    const shadowedTokens = this.shadowedTokensFor(replay, agent, header);
    if (!Number.isFinite(shadowedTokens)) return { shadowedTokens: undefined, pressureLimit: undefined, limit: undefined, source: 'unknown' };
    let pressureLimit;
    try {
      // Automatic compactions open a numbered turn; manual /compact uses turn:null. Only compactPressure
      // passes checkpointLimitTokens; overflow recovery uses compactRegion without it. For numbered-turn
      // automatic compactions we therefore use the pressure bound (conservative if it was overflow).
      let activeStart = null;
      for (const event of replay.events) {
        if (event?.type === 'compaction/start') activeStart = event;
        else if (event?.type === 'compaction/end') activeStart = null;
      }
      const auto = activeStart !== null && Number.isInteger(activeStart.data?.turn);
      const route = completeRoute(header?.config);
      if (auto && route && typeof this.ctx?.llm?.resolveModelInfo === 'function' && typeof this.ctx?.tokenMeter?.measure === 'function') {
        const info = await this.ctx.llm.resolveModelInfo(route.provider, route.model, undefined);
        const contextWindow = info?.context?.contextWindow;
        const override = (this.config?.modelPolicies ?? []).find(item => item.provider === route.provider && item.model === route.model);
        const thresholdRatio = override?.thresholdRatio ?? this.config?.thresholdRatio ?? 0.9;
        const headroomTokens = override?.headroomTokens ?? this.config?.headroomTokens ?? 32768;
        const measurement = this.ctx.tokenMeter.measure(agent.session, header);
        const totalTokens = Number(measurement?.totalTokens);
        if (Number.isInteger(contextWindow) && contextWindow > 0 && Number.isFinite(totalTokens)) {
          pressureLimit = pressureCheckpointLimit({ contextWindow, thresholdRatio, headroomTokens, totalTokens, shadowedTokens });
        }
      }
    } catch { pressureLimit = undefined; }
    let limit;
    let source;
    if (Number.isFinite(pressureLimit) && pressureLimit < shadowedTokens) { limit = pressureLimit; source = 'pressure+shadowed'; }
    else { limit = shadowedTokens; source = 'shadowed'; }
    return { shadowedTokens, pressureLimit, limit, source };
  }
  async summarize(input, agent, signal) {
    // Author decision: this plugin does not take over any non-PTC mode. Hand it back to 040 official implementation.
    const preset = detectPreset(agent);
    console.error(NOTICE + ' summarize gate source=' + preset.source + ' preset=' + String(preset.value) + ' ptc=' + preset.isPtc);
    if (!preset.isPtc) return super.summarize(input, agent, signal);
    try {
      const selection = summarizeTarget(agent, this.config);
      if (selection.target === undefined) throw new Error('no provider/model available for PTC summarization');
      return await this.summarizeRouted(input, agent, signal, selection.target, selection.explicit, selection.policy, true, selection.policyTarget);
    } catch (error) {
      this.ctx.logger?.warn?.(NOTICE + ' PTC summarize failed: ' + String(error?.message ?? error));
      throw error;
    }
  }
  async summarizeRouted(input, agent, signal, target, explicit, policy, allowFallback = true, policyTarget = undefined) {
    const route = await this.resolveRoute(target, signal, String(agent?.id ?? agent?.session?.id ?? ''));
    const base = [...(input.messages ?? [])];
    const ptcProfile = route.profile === 'ptc-v3';
    let instruction;
    let replay = null; let anchors = []; let language = 'en';
    if (ptcProfile) {
      // ADV-P0-2: official input.messages is the sole authoritative replay. Never re-derive the session surface
      // into the request. Anchors/evidence/topology are computed only from messages actually present in this replay.
      const events = await readEventsSnapshot(agent?.session);
      replay = mapReplayContext({ session: agent?.session, input, events });
      anchors = selectReplayAnchors(input, replay);
      language = languageForReplay(replay, base);
      const lineage = collectReplayLineage(replay);
      const topology = renderReplayTopology(replay, lineage);
      const anchorText = renderAnchors(anchors);
      const pointerText = renderPointers(anchors);
      instruction = renderPromptTemplate(route.template, { language_rule: languageRule(language), topology, timeline_anchors: anchorText || '- (none)', evidence_pointers: pointerText || '- (none)' });
    } else instruction = route.template;
    const instructionMessage = { role: 'user', content: [{ type: 'text', text: instruction }] };
    const messages = [...base, instructionMessage];
    const baseInputTokens = Number.isFinite(input?.inputTokens) ? input.inputTokens : null;
    const instructionPrice = typeof estimate?.estimateContent === 'function' ? priceInstruction(estimate, instruction) : estimateInputTokens([{ content: instructionMessage.content }]);
    const draftBudgetInput = baseInputTokens !== null ? baseInputTokens + instructionPrice : estimateInputTokens(messages);
    const toolMessages = base.filter(message => message?.role === 'tool');
    const toolChars = toolMessages.reduce((sum, message) => sum + (Array.isArray(message?.content) ? message.content.reduce((count, block) => count + (typeof block?.text === 'string' ? block.text.length : 0), 0) : 0), 0);
    const omissionNote = base.some(message => message?.role === 'user' && Array.isArray(message.content) && typeof message.content[0]?.text === 'string' && message.content[0].text.startsWith('[... earlier messages omitted ...]'));
    console.error(NOTICE + ' summarize attempt target=' + target.provider + '/' + target.model + ' profile=' + route.profile + ' messages=' + base.length + ' mapped=' + (replay === null ? 0 : replay.mapped.length) + ' toolMessages=' + toolMessages.length + ' toolChars=' + toolChars + ' omissionNote=' + omissionNote + ' inputTokens=' + (baseInputTokens === null ? 'n/a' : baseInputTokens) + ' instructionTokens=' + instructionPrice + ' budgetInput=' + draftBudgetInput);
    let result;
    try { result = await this.callModel(messages, agent, target, signal, input.tools, policy, draftBudgetInput); }
    catch (error) {
      const code = error?.code ?? error?.failure?.code;
      if (code === 'CONTEXT_WINDOW_EXCEEDED') console.error(NOTICE + ' size-reject target=' + target.provider + '/' + target.model + ' code=' + code + ' budgetInput=' + draftBudgetInput + ' inputTokens=' + (baseInputTokens === null ? 'n/a' : baseInputTokens) + ' instructionTokens=' + instructionPrice + ' mapped=' + (replay === null ? 0 : replay.mapped.length) + ' toolMessages=' + toolMessages.length + ' toolChars=' + toolChars + ' omissionNote=' + omissionNote + ' configuredMax=' + String(policy?.maxTokens ?? this.config?.maxTokens) + ' minSummaryTokens=' + String(policy?.minSummaryTokens ?? this.config?.minSummaryTokens));
      const inputFailure = code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'IMAGE_OFFLOAD_REQUIRED' || code === 'COMPACTION_SUMMARY_TOO_LARGE' || signal?.aborted === true;
      const selected = selectedTarget(agent);
      if (!allowFallback || inputFailure || explicit || selected === undefined || (selected.provider === target.provider && selected.model === target.model)) throw error;
      // ADV-P0-3: fallback policy is resolved for the selected conversation route; explicit summary target may be a third model C.
      const fallbackPolicy = policyFor(this.config, selected);
      const fallbackWriter = explicitWriter(fallbackPolicy) ?? selected;
      this.ctx.logger?.warn?.(NOTICE + ' summary failed on ' + target.provider + '/' + target.model + '; retrying via policy for selected ' + selected.provider + '/' + selected.model + ' on writer ' + fallbackWriter.provider + '/' + fallbackWriter.model);
      console.error(NOTICE + ' summary fallback: ' + target.provider + '/' + target.model + ' -> policy(' + selected.provider + '/' + selected.model + ') writer ' + fallbackWriter.provider + '/' + fallbackWriter.model);
      return this.summarizeRouted(input, agent, signal, fallbackWriter, true, fallbackPolicy, false, policyTarget);
    }
    if (!ptcProfile) return result;
    try {
      return await this.enhancePtcV3({ draft: result, replay, input, agent, signal, route, target, policy, base, instructionMessage, draftBudgetInput, anchors, policyTarget });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      console.error(NOTICE + ' ptc-v3 enhancement failed (base summary kept): ' + String(error?.message ?? error));
      this.ctx.logger?.warn?.(NOTICE + ' ptc-v3 enhancement failed: ' + String(error?.message ?? error));
      return result;
    }
  }
  async enhancePtcV3({ draft, replay, input, agent, signal, route, target, policy, base, instructionMessage, draftBudgetInput, anchors, policyTarget = undefined }) {
    let result = draft;
    let reviewFindings = [];
    let reviewState = this.engineOptions.ptc.reviewPass === false ? 'disabled' : 'clean';
    if (this.engineOptions.ptc.reviewPass !== false) {
      const audit = auditDraft(result, replay);
      if (audit.findings.length > 0) {
        const notes = audit.findings.map(item => '- ' + item.code + ': ' + item.detail).join('\n');
        const reviewText = [
          'EXTERNAL REVIEW NOTES — not part of the checkpoint output',
          notes,
          '',
          'DRAFT CHECKPOINT:',
          textOfSummary(result.summary),
          '',
          'Apply these review notes to the draft. Keep the draft as the body: preserve its concrete history, user wording, corrections, and length. Do not summarize the draft again, do not add a review section, and do not self-audit. Return only the corrected checkpoint. For a state fact, cite an assistant or tool event; if the only evidence is a user instruction, use kind=requirement or remove the fact.',
        ].join('\n');
        const reviewMessage = { role: 'user', content: [{ type: 'text', text: reviewText }] };
        const reviewPrice = typeof estimate?.estimateContent === 'function' ? priceUserMessage(estimate, reviewText) : estimateInputTokens([{ content: reviewMessage.content }]);
        const reviewBudgetInput = draftBudgetInput + reviewPrice;
        try {
          const revised = await this.callModel([...base, reviewMessage, instructionMessage], agent, target, signal, input.tools, policy, reviewBudgetInput);
          const postReview = auditDraft(revised, replay);
          const missing = postReview.findings.filter(item => item.code === 'missing_section');
          if (missing.length > 0) {
            result = draft; reviewFindings = postReview.findings; reviewState = 'rejected-missing-sections';
            this.ctx.logger?.warn?.(NOTICE + ' external review rejected: missing sections; draft kept');
          } else {
            result = revised; reviewFindings = postReview.findings; reviewState = 'applied';
            this.ctx.logger?.info?.(NOTICE + ' external review applied: ' + audit.findings.length + ' draft finding(s); post-review ' + postReview.findings.length + ' finding(s)');
          }
        } catch (error) {
          if (signal?.aborted === true || error?.code === 'ABORTED') throw error;
          reviewState = 'skipped-error';
          this.ctx.logger?.warn?.(NOTICE + ' external review skipped: ' + String(error?.message ?? error));
        }
      }
    }
    const rawModelText = textOfSummary(result.summary);
    const sanitized = sanitizeModelSummary(rawModelText);
    let finalText = sanitized.text;
    if (sanitized.changed) {
      this.ctx.logger?.warn?.(NOTICE + ' stale engine tail in model output removed (bridgeBlocks=' + sanitized.removedBridgeBlocks + ', heading=' + sanitized.truncatedAtHeading + ')');
      console.error(NOTICE + ' model summary sanitized: stale engine metadata removed bridgeBlocks=' + sanitized.removedBridgeBlocks + ' heading=' + sanitized.truncatedAtHeading);
    }
    const factCheck = validateAndCorrectTemporalFacts(finalText, { ...input, messages: replay.mapped.map(item => item.message) }, replay.messageIndex, replay.scopedSession);
    finalText = factCheck.text;
    const modelBlocks = (sanitized.changed || finalText !== rawModelText) ? [{ type: 'text', text: finalText }] : [...result.summary];
    const skills = collectLoadedSkills(replay.events);
    const inventory = await this.readToolInventory(agent);
    const companion = this.companionStatus(inventory);
    const inputEstimate = Number.isFinite(input?.inputTokens) ? input.inputTokens : estimateInputTokens(replay.mapped.map(item => item.message));
    const evidenceIndex = buildEvidenceIndex(anchors, finalText, inputEstimate);
    const stateBoundary = renderReplayStateBoundary(replay, agent?.session);
    const auditText = composeAudit(factCheck.audit, reviewFindings);
    const suffixFull = composeSuffix({ skills, companion, evidenceIndex, stateBoundary, audit: auditText });
    const suffixLean = composeSuffix({ skills, companion, evidenceIndex, stateBoundary, audit: auditText, includeCompanion: false, includeEvidence: false });
    const suffixMinimal = composeSuffix({ skills, companion, evidenceIndex: '', stateBoundary: '', audit: '', includeCompanion: false, includeEvidence: false });
    const bridgeText = this.engineOptions.ptc.bridge === 'embedded' ? renderEmbeddedBridge({ profile: route.profile, routeStage: route.stage, promptSha256: route.promptSha256 }) : null;
    const budget = await this.checkpointBudgetFor(replay, agent, policyTarget);
    const candidates = [];
    const add = (level, blocks) => candidates.push({ level, blocks, tokens: this.estimateFramedTokens(blocks) });
    if (bridgeText !== null) add('full+bridge', [...modelBlocks, { type: 'text', text: suffixFull }, { type: 'text', text: bridgeText }]);
    add('suffix-full', [...modelBlocks, { type: 'text', text: suffixFull }]);
    add('lean', [...modelBlocks, { type: 'text', text: suffixLean }]);
    add('minimal', [...modelBlocks, { type: 'text', text: suffixMinimal }]);
    add('bare', [...modelBlocks]);
    const chosen = selectWithinBudget(candidates, budget.limit) ?? { level: 'bare', blocks: [...modelBlocks], shed: true, tokens: Number.NaN, limitTokens: null };
    const toolAnchors = anchors.filter(entry => entry.kind === 'tool').length;
    console.error(NOTICE + ' ptc-v3 enhance ok routeStage=' + route.stage + ' mapped=' + replay.mapped.length + ' anchors=' + anchors.length + ' toolAnchors=' + toolAnchors + ' inputTokensEst=' + inputEstimate + ' skills=' + skills.length + ' review=' + reviewState + ' verified=' + Number(factCheck.verified ?? 0) + ' verifiedState=' + Number(factCheck.verifiedState ?? 0) + ' corrections=' + (factCheck.corrections?.length ?? 0) + ' unverified=' + (factCheck.unverified?.length ?? 0) + ' evidenceIndex=' + (evidenceIndex ? 'present' : 'none') + ' companion=' + companion.toolInventory + ' enrichment=' + chosen.level + ' shed=' + (chosen.shed === true) + ' overBudget=' + (chosen.overBudget === true) + ' estTokens=' + chosen.tokens + ' shadowedEst=' + String(budget.shadowedTokens) + ' pressureLimitEst=' + String(budget.pressureLimit) + ' budgetLimit=' + String(budget.limit) + ' budgetSource=' + budget.source);
    return { ...result, summary: chosen.blocks };
  }
}
export { resolveHostModules, routeSummaryPrompt, resolveRoutingRoot, renderPromptTemplate, renderEmbeddedBridge, renderEmbeddedBridge as renderEmbeddedBridgeTail, EMBEDDED_BRIDGE_HEADING, HOST_MODULES };
