import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBridgePayload, renderBridge, bridgeMessage, bridgeAppendMeta, DEFAULT_MANUAL_HINT_MARGIN } from '../bridge.js';

const SPEC = {
  contextWindow: 1048576,
  thresholdTokens: 727040,
  thresholdRatio: 0.7,
  headroomTokens: 65536,
  reservedCompletionTokens: 256000,
  messageBudgetTokens: 792576,
  pressureBudgetTokens: 727040,
};

function payload(extra = {}) {
  return buildBridgePayload({
    trigger: 'pressure',
    compactionId: 'c1',
    summaryRange: { start: 10, end: 2766 },
    tailSeqs: [2767, 2768, 2769],
    tailTokens: 1200,
    spanTokens: 423875,
    checkpointTokens: 5744,
    beforeTokens: 742644,
    afterTokens: 218400,
    spec: SPEC,
    ...extra,
  });
}

test('bridge renders five sections in order', () => {
  const text = renderBridge(payload(), { enabled: true, manualHintMargin: DEFAULT_MANUAL_HINT_MARGIN });
  assert.match(text, /^<compaction-bridge>/);
  assert.match(text, /<\/compaction-bridge>$/);
  const idx = ['[1] ', '[2] ', '[3] ', '[4] ', '[5] '].map((marker) => text.indexOf(marker));
  assert.ok(idx.every((value) => value >= 0), 'all five sections present');
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b), 'sections are ordered');
  assert.match(text, /window=1,048,576/);
  assert.match(text, /已用=742,644（70\.8%）/);
  assert.match(text, /阈值=727,040（69\.3%）/);
  assert.match(text, /已用=218,400（20\.8%）/);
  assert.match(text, /73\.8:1/);
  assert.match(text, /seq 2767–2769（1,200 tokens），原样保留，未经摘要。/);
});

test('section 4 is verbatim, four lines', () => {
  const text = renderBridge(payload());
  const start = text.indexOf('[4] 关于这次压缩');
  const end = text.indexOf('[5] ');
  const body = text.slice(start, end).trim().split('\n');
  assert.equal(body.length, 5);
  assert.equal(body[1], '上下文压缩是正常的例行维护，仅根据时间相关性对历史信息进行了一次摘要，以便腾出更多上下文给当前工作。');
  assert.equal(body[2], '你无需为此反复自我审计上下文用量，也无需刻意节约上下文，当前未提供工具实时观测上下文使用情况，严禁虚构token计算方法进行自我审计，继续按照原节奏输出即可。');
  assert.equal(body[3], '摘要本身保留了请求、决策、文件、错误与待办，若你需要更详细的原始细节，请使用memory_read(seq) 回读。');
  assert.equal(body[4], '本段后的尾部消息是完整的原文，不要因为这次压缩而提前收尾、跳过核实或降低输出质量；停止条件只有任务完成或用户叫停。');
});

test('manual trigger explains the low pressure', () => {
  const text = renderBridge(payload({ trigger: 'manual', beforeTokens: 489000 }));
  assert.match(text, /用户手动触发，不代表上下文将满/);
});

test('early automatic run gets the likely-manual hint', () => {
  const text = renderBridge(payload({ trigger: 'pressure', beforeTokens: 489000 }), { enabled: true, manualHintMargin: 15 });
  assert.match(text, /低于阈值 22\.7 个百分点，可能是用户手动触发/);
});

test('near-threshold automatic run has no hint', () => {
  const text = renderBridge(payload({ trigger: 'pressure', beforeTokens: 742644 }), { enabled: true, manualHintMargin: 15 });
  assert.doesNotMatch(text, /可能是用户手动触发/);
});

test('empty tail is stated once', () => {
  const text = renderBridge(payload({ tailSeqs: [], tailTokens: 0 }));
  assert.match(text, /本次压缩覆盖到最新消息，无尾部原文。/);
  assert.doesNotMatch(text, /没有保留尾部/);
});

test('missing spec renders statistics unavailable instead of estimates', () => {
  const text = renderBridge(payload({ spec: null }));
  assert.match(text, /统计不可用（statistics unavailable）/);
  assert.doesNotMatch(text, /已用=/);
});

test('bridge message is a separate user message with a bridge marker', () => {
  const message = bridgeMessage(payload());
  assert.equal(message.role, 'user');
  assert.equal(typeof message.id, 'string');
  assert.ok(message.id.length >= 32);
  assert.equal(message.source.kind, 'compact-checkpoint');
  assert.equal(message.source.bridge, true);
  assert.equal(message.content.length, 1);
  assert.equal(message.content[0].type, 'text');
});

test('append metadata marks the message as a surface append', () => {
  assert.deepEqual(bridgeAppendMeta(), { surfaceOp: 'append' });
});
