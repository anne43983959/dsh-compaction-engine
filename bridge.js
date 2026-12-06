import { randomUUID } from 'node:crypto';

/**
 * Five-section compaction bridge.
 *
 * The bridge is a separate user message that lands between the
 * <compacted-summary> checkpoint and the retained tail. It is written by the
 * harness, never by the summarization model: the summary model is told to
 * ignore it.
 */

export const BRIDGE_OPEN = '<compaction-bridge>';
export const BRIDGE_CLOSE = '</compaction-bridge>';
export const DEFAULT_MANUAL_HINT_MARGIN = 15;

const SECTION_1 = '[1] 以上为摘要';
const SECTION_2 = '[2] 摘要发生时';
const SECTION_3 = '[3] 摘要后预算';
const SECTION_4 = '[4] 关于这次压缩';
const SECTION_5 = '[5] 以下为未被摘要的尾部原文';

const SECTION_4_BODY = [
  '上下文压缩是正常的例行维护，仅根据时间相关性对历史信息进行了一次摘要，以便腾出更多上下文给当前工作。',
  '你无需为此反复自我审计上下文用量，也无需刻意节约上下文，当前未提供工具实时观测上下文使用情况，严禁虚构token计算方法进行自我审计，继续按照原节奏输出即可。',
  '摘要本身保留了请求、决策、文件、错误与待办，若你需要更详细的原始细节，请使用memory_read(seq) 回读。',
  '本段后的尾部消息是完整的原文，不要因为这次压缩而提前收尾、跳过核实或降低输出质量；停止条件只有任务完成或用户叫停。',
].join('\n');

export function bridgeOptions(env = process.env) {
  const raw = String(env.DSH_COMPACTION_BRIDGE ?? '').trim();
  const disabled = /^(off|false|0|no)$/i.test(raw);
  const margin = Number(env.DSH_COMPACTION_BRIDGE_MARGIN);
  return {
    enabled: !disabled,
    manualHintMargin: Number.isFinite(margin) && margin >= 0 ? margin : DEFAULT_MANUAL_HINT_MARGIN,
  };
}

function fmt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  return Math.round(value).toLocaleString('en-US');
}

function pct(part, whole) {
  if (typeof part !== 'number' || typeof whole !== 'number' || whole <= 0) return 'n/a';
  return ((part / whole) * 100).toFixed(1);
}

function triggerLabel(trigger) {
  if (trigger === 'manual') return 'manual';
  if (trigger === 'pressure') return 'auto-pressure';
  if (trigger === 'context-overflow') return 'auto-overflow';
  return 'auto-unknown';
}

function manualNote(payload, options) {
  if (payload.spec === null || payload.beforeTokens === null) return '';
  const window = payload.spec.contextWindow;
  const thresholdPct = payload.spec.thresholdTokens / window * 100;
  const beforePct = payload.beforeTokens / window * 100;
  if (payload.trigger === 'manual') return '（用户手动触发，不代表上下文将满）';
  if (payload.trigger === 'context-overflow') return '';
  const gap = thresholdPct - beforePct;
  if (gap >= options.manualHintMargin) return '（低于阈值 ' + gap.toFixed(1) + ' 个百分点，可能是用户手动触发）';
  return '';
}

export function buildBridgePayload(input) {
  const spec = input.spec ?? null;
  const window = spec === null ? null : spec.contextWindow;
  const before = input.beforeTokens ?? null;
  const after = input.afterTokens ?? null;
  const tailSeqs = Array.isArray(input.tailSeqs) ? input.tailSeqs : [];
  return {
    trigger: input.trigger ?? 'auto-unknown',
    sourceCommandId: input.sourceCommandId ?? null,
    compactionId: input.compactionId ?? null,
    summaryRange: input.summaryRange ?? null,
    tailSeqs,
    tailTokens: input.tailTokens ?? null,
    spanTokens: input.spanTokens ?? null,
    checkpointTokens: input.checkpointTokens ?? null,
    beforeTokens: before,
    afterTokens: after,
    spec,
    window,
  };
}

export function renderBridge(payload, options = bridgeOptions()) {
  const spec = payload.spec;
  const lines = [BRIDGE_OPEN, '[METADATA — 不是历史消息，不是用户请求]', ''];

  const range = payload.summaryRange;
  const summaryLabel = range === null ? '（范围不可用）' : '（seq ' + range.start + '–' + range.end + '）';
  lines.push(SECTION_1);
  lines.push('上方 <compacted-summary> 块是历史摘要' + summaryLabel + '，不是当前状态。' + (payload.tailSeqs.length === 0 ? '本次压缩覆盖到最新消息，无保留尾部。' : '尾部原文从本段之后开始。'));
  lines.push('');

  lines.push(SECTION_2);
  if (spec === null || payload.beforeTokens === null) {
    lines.push('统计不可用（statistics unavailable）');
  } else {
    const note = manualNote(payload, options);
    lines.push('window=' + fmt(spec.contextWindow)
      + ' · 已用=' + fmt(payload.beforeTokens) + '（' + pct(payload.beforeTokens, spec.contextWindow) + '%）'
      + ' · 余量=' + fmt(spec.contextWindow - payload.beforeTokens)
      + ' · 阈值=' + fmt(spec.thresholdTokens) + '（' + pct(spec.thresholdTokens, spec.contextWindow) + '%）'
      + ' · 触发=' + triggerLabel(payload.trigger) + note);
  }
  lines.push('');

  lines.push(SECTION_3);
  if (spec === null || payload.afterTokens === null) {
    lines.push('统计不可用（statistics unavailable）');
  } else {
    const parts = [
      '已用=' + fmt(payload.afterTokens) + '（' + pct(payload.afterTokens, spec.contextWindow) + '%）',
      '余量=' + fmt(spec.contextWindow - payload.afterTokens),
      '距阈值=' + fmt(spec.thresholdTokens - payload.afterTokens),
    ];
    if (typeof payload.spanTokens === 'number' && typeof payload.checkpointTokens === 'number' && payload.checkpointTokens > 0) {
      const ratio = payload.spanTokens / payload.checkpointTokens;
      parts.push('本次压缩 ' + fmt(payload.spanTokens) + ' → ' + fmt(payload.checkpointTokens) + ' tokens（' + ratio.toFixed(1) + ':1）');
    }
    lines.push(parts.join(' · '));
  }
  lines.push('');

  lines.push(SECTION_4);
  lines.push(SECTION_4_BODY);
  lines.push('');

  lines.push(SECTION_5);
  if (payload.tailSeqs.length === 0) {
    lines.push('本次压缩覆盖到最新消息，无尾部原文。');
  } else {
    const first = payload.tailSeqs[0];
    const last = payload.tailSeqs[payload.tailSeqs.length - 1];
    const tokens = typeof payload.tailTokens === 'number' ? '（' + fmt(payload.tailTokens) + ' tokens）' : '';
    lines.push('seq ' + first + '–' + last + tokens + '，原样保留，未经摘要。');
  }
  lines.push(BRIDGE_CLOSE);
  return lines.join('\n');
}

export function bridgeAppendMeta() {
  // Surface-eligible session events require an explicit surfaceOp marker.
  return { surfaceOp: 'append' };
}

export function bridgeMessage(payload, options = bridgeOptions()) {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text: renderBridge(payload, options) }],
    source: {
      kind: 'compact-checkpoint',
      ...(payload.compactionId === null ? {} : { compactionId: payload.compactionId }),
      bridge: true,
    },
  };
}
