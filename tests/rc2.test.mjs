import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { fittedOutputCap, inputBudget, selectWithinBudget, pressureCheckpointLimit, CHECKPOINT_PREAMBLE } from '../lib/budget.js';
import { sanitizeModelSummary, renderEmbeddedBridge, EMBEDDED_BRIDGE_HEADING } from '../lib/embedded-bridge.js';
import {
  mapReplayContext, selectReplayAnchors, languageForReplay, collectReplayLineage, renderReplayTopology,
  renderReplayStateBoundary, collectLoadedSkills, renderReloadCheckpoint, buildEvidenceIndex, renderPointers,
  validateAndCorrectTemporalFacts, estimateInputTokens,
} from '../lib/replay-context.js';
import { memoryReadFromSession, buildMemoryReadDefinition, MEMORY_READ_MAX_CHARS } from '../lib/memory-read.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, '..');
const ROOT = path.resolve(PKG, '../..');
const RC2_BIN = path.join(ROOT, 'versions/0.4.0-rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js');
const rc2Require = createRequire(fs.realpathSync(RC2_BIN));
process.env.DSH_COMPACTION_BASIC_URL = pathToFileURL(rc2Require.resolve('@deepseek-ai/dsh-compaction-basic')).href;
process.env.DSH_TOOLS_URL = pathToFileURL(rc2Require.resolve('@deepseek-ai/dsh-tools')).href;
process.env.DSH_LLM_URL = pathToFileURL(rc2Require.resolve('@deepseek-ai/dsh-llm')).href;
process.env.DSH_HOME = path.join(ROOT, '.sandbox/lead-takeover-20261230/test-home-without-compaction');
const Engine = (await import('../index.js')).default;

const ROLE_SOURCE = (role, extra = {}) => role === 'user' ? { kind: 'user', ...extra } : role === 'assistant' ? { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash', ...extra } : role === 'system' ? { kind: 'system-prompt', ...extra } : role === 'tool' ? { kind: 'tool', callId: extra.toolCallId ?? 'call-1', ...extra } : { kind: 'test', ...extra };
function message(id, role, text, extra = {}) {
  return { id, role, source: ROLE_SOURCE(role, extra.source ?? {}), content: [{ type: 'text', text }], ...extra.fields };
}
function fixture() {
  const system = message('m-sys', 'system', 'You are a test assistant.');
  const user1 = message('m-u1', 'user', '请记住口令 青松-岚月-112 并核对报告 HX-040。');
  const asst1 = message('m-a1', 'assistant', '已记录口令 青松-岚月-112，开始读取工具结果。');
  const ORIGINAL_TOOL = '读取完成。工具摘要-青岚-7319。原工具独有-未发送-5591。' + '甲'.repeat(2600);
  const SENT_TOOL = '原始工具输出已缩短。关键结果-青岚-7319。' + '证'.repeat(2200);
  const toolMsgOriginal = message('m-t1', 'tool', ORIGINAL_TOOL, { source: { toolCallId: 'call-1' }, fields: { toolCallId: 'call-1' } });
  const toolMsgSent = message('m-t1', 'tool', SENT_TOOL, { source: { toolCallId: 'call-1' }, fields: { toolCallId: 'call-1' } });
  const asst2 = message('m-a2', 'assistant', '最终构建成功：产物编号 HX-040，口令 赤霞-飞羽-229，耗时 42 秒。');
  const tailUser = message('m-u2', 'user', '当前尾部口令 墨玉-惊雷-7788 不在本次回放。');
  const events = [
    { seq: 0, type: 'system/message', data: { turn: 0, step: 0, message: system } },
    { seq: 1, type: 'user/message', data: user1 },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, message: asst1 } },
    { seq: 3, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name: 'pwsh', arguments: '{}' } },
    { seq: 4, type: 'tool/result', data: { turn: 1, step: 1, message: toolMsgOriginal } },
    { seq: 5, type: 'assistant/message', data: { turn: 1, step: 2, message: asst2 } },
    { seq: 6, type: 'user/message', data: tailUser },
    { seq: 7, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    { seq: 8, type: 'tool/call', data: { turn: 1, step: 2, callId: 'call-skill', name: 'skill', arguments: JSON.stringify({ name: 'writing' }) } },
  ];
  const bySeq = new Map(events.map(e => [e.seq, e]));
  const session = {
    seq: 9,
    surface: { nodes: [0, 1, 2, 4, 5, 6] },
    async readEvents(from = 0, toExclusive = 9) { return events.filter(e => e.seq >= from && e.seq < toExclusive); },
    deriveEventMessage(event) {
      if (event.type === 'user/message') return event.data;
      if (event.type === 'system/message' || event.type === 'developer/message' || event.type === 'assistant/message' || event.type === 'tool/result') return event.data.message;
      return null;
    },
    eventAt(seq) { return bySeq.get(seq); },
  };
  const omissionNote = { role: 'user', content: [{ type: 'text', text: '[... earlier messages omitted ...]' }] };
  const input = { inputTokens: 25000, messages: [omissionNote, system, user1, asst1, toolMsgSent, asst2] };
  return { events, session, input, system, user1, asst1, toolMsgOriginal, toolMsgSent, asst2, tailUser };
}
const ALL_SECTIONS = ['Primary Request and Intent','Key Technical Concepts','Files and Code','Errors and Fixes','Pending Jobs','Current Work','Next Step','Critical Context','Temporal Facts'];
function summaryText(factLines) {
  const body = ALL_SECTIONS.map(section => '## ' + section + '\n' + (section === 'Temporal Facts' ? factLines.join('\n') : '- (test)')).join('\n\n');
  return body;
}
const ENHANCE_DRAFT = summaryText([
  '- 用户口令: 青松-岚月-112 (seq=1, kind=requirement; evidence="青松-岚月-112")',
  '- 最终构建成功: 产物编号 HX-040，口令 赤霞-飞羽-229 (seq=5, turn=2, kind=state; evidence="产物编号 HX-040，口令 赤霞-飞羽-229")',
]);
const GOOD_DRAFT = summaryText([
  '- 用户口令: 青松-岚月-112 (seq=1, kind=requirement; evidence="青松-岚月-112")',
  '- 最终构建成功: 产物编号 HX-040，口令 赤霞-飞羽-229 (seq=5, turn=2, kind=state; evidence="产物编号 HX-040，口令 赤霞-飞羽-229")',
  '- 工具结果关键: 关键结果-青岚-7319 (seq=4, turn=1, kind=state; evidence="关键结果-青岚-7319")',
  '- 尾部事实: 墨玉-惊雷-7788 (seq=6, kind=state; evidence="墨玉-惊雷-7788")',
  '- 未发送原文: 原工具独有-未发送-5591 (seq=4, turn=1, kind=state; evidence="原工具独有-未发送-5591")',
  '- 错误引用: 最终构建成功 (seq=4, kind=state; evidence="最终构建成功")',
]);

test('budget: fittedOutputCap and inputBudget match rc2 official formulas at boundary values', () => {
  assert.equal(fittedOutputCap(65536, 1_000_000, 100_000), 65536);
  assert.equal(fittedOutputCap(65536, 1_000_000, 990_000), 7500);
  assert.equal(fittedOutputCap(8192, 1_000_000, 500_000), 8192);
  assert.equal(fittedOutputCap(65536, 100_000, 90_000), 7500);
  assert.equal(fittedOutputCap(65536, 1000, 950), 37);
  assert.ok(fittedOutputCap(65536, 1000, 1000) <= 0);
  assert.equal(inputBudget(1024, 100_000), 100_000 - Math.ceil(1024 * 4 / 3));
  assert.equal(inputBudget(40000, 100_000), 100_000 - Math.ceil(40000 * 4 / 3));
  assert.equal(inputBudget(120000, 1_000_000), 1_000_000 - 120000 - 32768);
});

test('budget: selectWithinBudget keeps richest inside estimate and sheds optional enrichment when tight', () => {
  const mk = (level, tokens) => ({ level, tokens, blocks: [{ type: 'text', text: level }] });
  const list = [mk('full+bridge', 1300), mk('suffix-full', 1000), mk('lean', 800), mk('bare', 500)];
  assert.equal(selectWithinBudget(list, 5000).level, 'full+bridge');
  assert.equal(selectWithinBudget(list, 1200).level, 'suffix-full');
  assert.equal(selectWithinBudget(list, 900).level, 'lean');
  assert.equal(selectWithinBudget(list, 600).level, 'bare');
  assert.equal(selectWithinBudget(list, 400).overBudget, true);
  assert.equal(selectWithinBudget(list, undefined).level, 'full+bridge');
  assert.equal(selectWithinBudget(list, 0).level, 'bare');
  assert.equal(selectWithinBudget(list, 0).overBudget, true);
  assert.equal(selectWithinBudget(list, -9563).level, 'bare');
  assert.equal(selectWithinBudget(list, -9563).overBudget, true);
});

test('budget: pressureCheckpointLimit mirrors compactPressure room and never exceeds shadowed tokens', () => {
  assert.equal(pressureCheckpointLimit({ contextWindow: 1000000, thresholdRatio: 0.9, headroomTokens: 32768, totalTokens: 950000, shadowedTokens: 800000 }), 750000);
  assert.equal(pressureCheckpointLimit({ contextWindow: 1000000, thresholdRatio: 0.9, headroomTokens: 32768, totalTokens: 850000, shadowedTokens: 800000 }), 800000);
  assert.equal(pressureCheckpointLimit({ contextWindow: 1000000, thresholdRatio: 0.9, headroomTokens: 32768, totalTokens: 990000, shadowedTokens: 80000 }), -10000);
  assert.equal(pressureCheckpointLimit({ contextWindow: 1000000, thresholdRatio: 1, headroomTokens: 992000, totalTokens: 8100, shadowedTokens: 8000 }), 7900);
  assert.ok(CHECKPOINT_PREAMBLE.startsWith('This is an automatically generated checkpoint'));
});

test('sanitizer removes stale embedded bridge / old engine suffix but keeps model body; raw tags stripped', () => {
  const plain = '## Primary Request and Intent\n- keep me\n## Temporal Facts\n- a (seq=1)';
  assert.deepEqual(sanitizeModelSummary(plain), { text: plain, changed: false, removedBridgeBlocks: 0, truncatedAtHeading: false });
  const stale = plain + '\n\n' + EMBEDDED_BRIDGE_HEADING + '\n> old engine note STALE-991\n\n## Loaded Skills\n- old-skill';
  const cleaned = sanitizeModelSummary(stale);
  assert.equal(cleaned.text, plain);
  assert.equal(cleaned.truncatedAtHeading, true);
  assert.ok(!cleaned.text.includes('STALE-991'));
  const tagged = 'BODY-A\n<compaction-bridge>old meta STALE-123</compaction-bridge>\nBODY-B <compacted-summary>';
  const c2 = sanitizeModelSummary(tagged);
  assert.ok(!c2.text.includes('STALE-123'));
  assert.ok(c2.text.includes('BODY-A'));
  assert.ok(c2.text.includes('BODY-B'));
  assert.equal(c2.removedBridgeBlocks, 1);
  assert.equal(renderEmbeddedBridge(), renderEmbeddedBridge());
});

test('replay mapping uses message ids in input.messages only; omitted/retained messages never become anchors', () => {
  const { session, input, toolMsgSent } = fixture();
  const replay = mapReplayContext({ session, input, events: fixture().events });
  assert.deepEqual(replay.mapped.map(item => item.seq), [0, 1, 2, 4, 5]);
  assert.equal(replay.mapped.find(item => item.seq === 4).message.content[0].text, toolMsgSent.content[0].text);
  const anchors = selectReplayAnchors(input, replay);
  assert.deepEqual(anchors.map(entry => entry.seq), [1, 2, 4, 5]);
  assert.equal(anchors.find(entry => entry.seq === 4).kind, 'tool');
  assert.equal(anchors.find(entry => entry.seq === 4).tool, 'pwsh');
  assert.equal(anchors.find(entry => entry.seq === 4).chars, toolMsgSent.content[0].text.length);
  assert.ok(!anchors.some(entry => entry.seq === 6));
  assert.equal(languageForReplay(replay), 'zh');
  const ptr = renderPointers(anchors);
  assert.match(ptr, /seq=4 .*read=memory_read\(seq=4\)/);
  assert.ok(!ptr.includes('seq=6 '));
});

test('Temporal Facts: verified only against replay text (shortened tool result / scoped seq), wrong seq corrected, unknown kept unverified', () => {
  const { session, input, events } = fixture();
  const replay = mapReplayContext({ session, input, events });
  const result = validateAndCorrectTemporalFacts(GOOD_DRAFT, input, replay.messageIndex, replay.scopedSession);
  assert.equal(result.verifiedRequirement >= 1, true);
  assert.equal(result.verifiedState >= 2, true);
  assert.equal(result.corrections.length, 1);
  assert.match(result.text, /错误引用: 最终构建成功 \(seq=5, turn=1;kind=state;evidence="最终构建成功"\)/);
  assert.ok(result.unverified.some(line => line.includes('墨玉-惊雷-7788')));
  assert.ok(result.unverified.some(line => line.includes('原工具独有-未发送-5591')));
  assert.ok(!result.text.includes('(seq=6, kind=state'));
  assert.match(result.audit, /## Fact Audit/);
  assert.match(result.audit, /verified by evidence quote: 3 fact\(s\)/);
  assert.match(result.audit, /- corrected: seq=4 -> seq=5/);
});

test('Temporal Facts citation scanner tolerates parentheses and escaped quotes inside evidence (no corruption on replacement)', () => {
  const sourceText = '附录全文（162 行）已读取并打印，最终答复未引用';
  const session = { seq: 98, eventAt: seq => seq === 96 ? { seq: 96, type: 'tool/result', data: { turn: 1, message: { role: 'tool', content: [{ type: 'text', text: sourceText }] } } } : (seq === 97 ? { seq: 97, type: 'tool/result', data: { turn: 1, message: { role: 'tool', content: [{ type: 'text', text: 'other evidence text' }] } } } : undefined) };
  const verifiedText = '## Temporal Facts\n- 附录证明: 已读取 (seq=96, turn=1; kind=state; evidence="' + sourceText + '").';
  const ok = validateAndCorrectTemporalFacts(verifiedText, {}, undefined, session);
  assert.equal(ok.verifiedState, 1);
  assert.equal(ok.corrections.length, 0);
  assert.equal(ok.unverified.length, 0);
  assert.equal(ok.text, verifiedText);
  const badText = '## Temporal Facts\n- 附录证明: 未找到引文 (seq=97, turn=1; kind=state; evidence="完全不存在（含括号）的引文").\n- 技能加载: 已完成 (seq=97, turn=1; kind=state; evidence="<skill_content name=\\"dsh-doc\\">").';
  const bad = validateAndCorrectTemporalFacts(badText, {}, undefined, session);
  assert.equal(bad.unverified.length, 2);
  assert.ok(bad.text.includes('- 附录证明: 未找到引文 (source=unverified).'));
  assert.ok(!bad.text.includes('含括号）的引文").'));
  assert.ok(bad.text.includes('- 技能加载: 已完成 (source=unverified).'));
  assert.ok(!bad.text.includes('dsh-doc\">").'));
});

test('Temporal Facts: failed tool result cannot certify state; multiline citation is degraded without residual', () => {
  const failed = { seq: 70, type: 'tool/result', data: { isError: true, turn: 1, message: { id: 'tf', role: 'tool', isError: true, toolCallId: 'cf', source: { kind: 'tool', callId: 'cf' }, content: [{ type: 'text', text: 'ERROR-PHRASE failed' }] } } };
  const ok = { seq: 71, type: 'tool/result', data: { turn: 1, message: { id: 'ok', role: 'tool', isError: false, toolCallId: 'co', source: { kind: 'tool', callId: 'co' }, content: [{ type: 'text', text: 'success phrase' }] } } };
  const session = { seq: 72, eventAt: seq => seq === 70 ? failed : (seq === 71 ? ok : undefined) };
  const failedText = '## Temporal Facts\n- 失败结果当作状态: ERROR-PHRASE failed (seq=70, turn=1; kind=state; evidence="ERROR-PHRASE failed").';
  const a = validateAndCorrectTemporalFacts(failedText, {}, undefined, session);
  assert.equal(a.verifiedState, 0);
  assert.equal(a.unverified.length, 1);
  assert.equal(a.text, '## Temporal Facts\n- 失败结果当作状态: ERROR-PHRASE failed (source=unverified).');
  const okText = '## Temporal Facts\n- 成功结果: success phrase (seq=71, turn=1; kind=state; evidence="success phrase").';
  const b = validateAndCorrectTemporalFacts(okText, {}, undefined, session);
  assert.equal(b.verifiedState, 1); assert.equal(b.text, okText);
  const multiline = '## Temporal Facts\n- 跨行引文: 结果 (seq=71, turn=1; kind=state; evidence="success\nphrase").\n- 后续已标未验证: 其他 (source=unverified).';
  const c = validateAndCorrectTemporalFacts(multiline, {}, undefined, session);
  assert.ok(c.unverified.length >= 1);
  assert.ok(!c.text.includes('seq=71'));
  assert.ok(c.text.includes('- 跨行引文: 结果 (source=unverified).'));
  assert.ok(c.text.includes('- 后续已标未验证: 其他 (source=unverified).'));
  assert.equal(c.verifiedState, 0);
});

test('lineage generation follows compaction/summary.shadowedSeqs membership, not numeric start..end ranges', () => {
  const events = [
    { seq: 1, type: 'user/message', data: message('x1', 'user', 'u') },
    { seq: 9, type: 'user/message', data: { id: 'cp-a', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'cmp-A' }, content: [{ type: 'text', text: 'checkpoint A' }] } },
    { seq: 8, type: 'compaction/summary', data: { compactionId: 'cmp-A', shadowedSeqs: [1, 2], shadowedRange: { start: 1, end: 2 }, shadowedTokenCount: 1000 } },
    { seq: 11, type: 'user/message', data: { id: 'cp-b', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'cmp-B' }, content: [{ type: 'text', text: 'checkpoint B' }] } },
    { seq: 10, type: 'compaction/summary', data: { compactionId: 'cmp-B', shadowedSeqs: [9, 3, 4], shadowedRange: { start: 9, end: 4 }, shadowedTokenCount: 1500 } },
  ];
  const both = collectReplayLineage({ events, includedSeqs: new Set([9, 11]) });
  assert.deepEqual(both.map(entry => [entry.seq, entry.generation]), [[9, 1], [11, 2]]);
  const onlyNewest = collectReplayLineage({ events, includedSeqs: new Set([11]) });
  assert.deepEqual(onlyNewest.map(entry => [entry.seq, entry.generation]), [[11, 2]]);
  const topo = renderReplayTopology({ mapped: [{ seq: 0 }, { seq: 11 }] }, both);
  assert.match(topo, /gen1 checkpoint @ seq=9/);
  assert.match(topo, /gen2 checkpoint @ seq=11/);
  assert.match(topo, /no retained current tail is appended/);
});

test('state boundary follows surface order: a seq smaller than a checkpoint seq can still be the retained tail', () => {
  const tailEvent = { seq: 103, type: 'assistant/message', data: { turn: 2, step: 1, message: message('m-z', 'assistant', 'tail reply') } };
  const replay = { mapped: [{ seq: 0 }, { seq: 301 }, { seq: 102 }], surfaceNodes: [0, 301, 102, 103], eventsBySeq: new Map([[103, tailEvent]]), latestSessionSeq: 103 };
  const text = renderReplayStateBoundary(replay, {});
  assert.match(text, /surface nodes after the replayed span: 1/);
  assert.match(text, /last retained assistant after replay: seq=103/);
  assert.match(text, /un-summarized originals/);
});

test('loaded skills, reload checkpoint, evidence index are bounded deterministic text', () => {
  const { session, input, events } = fixture();
  events.push({ seq: 9, type: 'tool/call', data: { turn: 1, step: 2, callId: 'c2', name: 'skill', arguments: JSON.stringify({ name: 'writing' }) } });
  events.push({ seq: 10, type: 'tool/ptc-dispatch', data: { name: 'skill', subCallId: 's1', isError: true, arguments: JSON.stringify({ name: 'failed-skill' }) } });
  events.push({ seq: 11, type: 'tool/ptc-dispatch', data: { name: 'skill', subCallId: 's2', isError: false, arguments: JSON.stringify({ name: 'docx' }) } });
  events.push({ seq: 12, type: 'tool/call', data: { turn: 1, step: 3, callId: 'c3', name: 'skill', arguments: JSON.stringify({ name: 'broken-top-level' }) } });
  events.push({ seq: 13, type: 'tool/result', data: { turn: 1, step: 3, message: { id: 'm-bad', role: 'tool', toolCallId: 'c3', isError: true, content: [{ type: 'text', text: 'unknown skill' }], source: { kind: 'tool', callId: 'c3' } } } });
  const skills = collectLoadedSkills(events);
  assert.deepEqual(skills, ['writing', 'docx']);
  assert.match(renderReloadCheckpoint(skills), /reload required: writing/);
  const replay = mapReplayContext({ session, input, events });
  const anchors = selectReplayAnchors(input, replay);
  assert.equal(buildEvidenceIndex(anchors, GOOD_DRAFT, 25000), ''); // seq=4 is already cited in Temporal Facts, so the index omits it
  const idx = buildEvidenceIndex(anchors, ENHANCE_DRAFT, 25000);
  assert.match(idx, /## Evidence Index/);
  assert.match(idx, /seq=4 tool=pwsh .*read=memory_read\(seq=4\)/);
  assert.equal(buildEvidenceIndex(anchors, ENHANCE_DRAFT + ' memory_read(seq=4)', 25000).includes('seq=4 tool='), false);
});

test('memory_read: bounded, allowlisted conversation events only, current agent session', async () => {
  const { events, session } = fixture();
  const ok = await memoryReadFromSession(session, 1);
  assert.equal(ok.seq, 1); assert.equal(ok.type, 'user/message'); assert.match(ok.content, /青松-岚月-112/);
  const summary = await memoryReadFromSession(session, 8);
  assert.equal(summary.type, 'tool/call');
  const long = await memoryReadFromSession({ async readEvents() { return [{ seq: 50, type: 'user/message', data: { text: 'x'.repeat(100) } }]; } }, 50, { maxChars: 20 });
  assert.ok(long.content.endsWith('…[truncated]'));
  assert.equal(long.content.length, 20 + '…[truncated]'.length);
  await assert.rejects(memoryReadFromSession({ async readEvents() { return [{ seq: 51, type: 'request/header', data: { header: {} } }]; } }, 51), /not a readable conversation event/);
  await assert.rejects(memoryReadFromSession(session, 999), /no event at seq 999/);
  await assert.rejects(memoryReadFromSession(session, -1), /non-negative integer/);
  await assert.rejects(memoryReadFromSession(session, 1.5), /non-negative integer/);
  const { defineTool } = await import(pathToFileURL(rc2Require.resolve('@deepseek-ai/dsh-tools')).href);
  const definition = buildMemoryReadDefinition(defineTool);
  assert.equal(definition.name, 'memory_read');
  const value = await definition.execute({ seq: 1 }, { agent: { session } });
  assert.equal(value.seq, 1);
  assert.match(definition.output.render({ seq: 1 }, value)[0].text, /^seq=1 type=user\/message/);
  await assert.rejects(definition.execute({ seq: 1 }, {}), /requires an agent session/);
  assert.ok(MEMORY_READ_MAX_CHARS >= 4000);
});

function fakeEngine(streamImpl, options = {}) {
  const engine = Object.create(Engine.prototype);
  engine.engineOptions = { summaryRouting: { dir: '', maxPromptBytes: 65536 }, ptc: { reviewPass: options.reviewPass !== false, bridge: options.bridge ?? 'embedded' } };
  engine.config = { maxTokens: options.maxTokens ?? 65536, minSummaryTokens: options.minSummaryTokens ?? 1024, summarizationProvider: '', summarizationModel: '', modelPolicies: [] };
  const logs = [];
  engine.ctx = {
    logger: { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) },
    get(name) { if (name === 'tools') return this.tools; return undefined; },
    tools: { getRegistration() { return undefined; } },
    tokenMeter: { measure: () => ({ nodes: options.nodes ?? [], totalTokens: options.totalTokens }) },
    llm: { resolveModelInfo: async () => options.modelInfo ?? { name: 'DeepSeek-V4.1-Flash', context: { contextWindow: 1000000 }, reasoning: { efforts: [{ id: 'high' }] } }, stream: async function* (requestOptions) { engine.lastOptions = requestOptions; yield* streamImpl(requestOptions); } },
  };
  engine.logs = logs;
  return engine;
}
function streamReturning(text, usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }) {
  return async function* stream(options) {
    stream.options = options;
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
}

test('callModel: rc2 fittedOutputCap, minSummaryTokens rejection, reasoning effort support check', async () => {
  let captured;
  const engine = fakeEngine(async function* (options) { captured = options; yield { type: 'text-delta', index: 0, text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } }; }, { modelInfo: { name: 'x', context: { contextWindow: 1000 } } });
  let thrown; try { await engine.callModel([{ role: 'user', content: [{ type: 'text', text: 'x' }] }], { session: { id: 's1', requestHeader: () => ({ config: { provider: 'p', model: 'm', reasoningEffort: 'high' } }), toolHistory: () => [] } }, { provider: 'p', model: 'm' }, undefined, [{ name: 't' }], { maxTokens: 65536, minSummaryTokens: 1024 }, 950); } catch (e) { thrown = e; }
  assert.equal(thrown?.code, 'CONTEXT_WINDOW_EXCEEDED'); // rejected before any stream call
  assert.equal(captured, undefined);
  const engineCap = fakeEngine(async function* (options) { captured = options; yield { type: 'text-delta', index: 0, text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } }; }, { modelInfo: { name: 'x', context: { contextWindow: 1000 } } });
  const rCap = await engineCap.callModel([{ role: 'user', content: [{ type: 'text', text: 'x' }] }], { session: { id: 's1', requestHeader: () => ({ config: { provider: 'p', model: 'm', reasoningEffort: 'high' } }), toolHistory: () => [] } }, { provider: 'p', model: 'm' }, undefined, [{ name: 't' }], { maxTokens: 65536, minSummaryTokens: 10 }, 950);
  assert.equal(captured.maxTokens, 37);
  assert.equal(rCap.maxTokens, 37);
  assert.equal(captured.reasoningEffort, undefined);
  assert.equal(rCap.llmStreamCall, true);
  const engine2 = fakeEngine(streamReturning('ok'), { modelInfo: { name: 'x', context: { contextWindow: 1000000 }, reasoning: { efforts: [{ id: 'high' }] } } });
  const r2 = await engine2.callModel([{ role: 'user', content: [{ type: 'text', text: 'x' }] }], { session: { id: 's1', requestHeader: () => ({ config: { provider: 'p', model: 'm', reasoningEffort: 'high' } }), toolHistory: () => [] } }, { provider: 'p', model: 'm' }, undefined, undefined, { maxTokens: 65536, minSummaryTokens: 1024 }, 100000);
  assert.equal(r2.maxTokens, 65536);
  assert.equal(engine2.lastOptions.reasoningEffort, 'high');
});


function enhanceArgs(engine, fixture, extra = {}) {
  const replay = mapReplayContext({ session: fixture.session, input: fixture.input, events: fixture.events });
  const anchors = selectReplayAnchors(fixture.input, replay);
  return { draft: { summary: [{ type: 'text', text: ENHANCE_DRAFT }], rawOutput: [{ type: 'text', text: ENHANCE_DRAFT }], llmStreamCall: true, provider: 'p', model: 'm', maxTokens: 10, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }, replay, input: fixture.input, agent: { session: fixture.session, ctx: {} }, signal: undefined, route: { profile: 'ptc-v3', stage: 'standard' }, target: { provider: 'p', model: 'm' }, policy: { maxTokens: 65536, minSummaryTokens: 1024 }, base: fixture.input.messages, instructionMessage: { role: 'user', content: [{ type: 'text', text: 'instr' }] }, draftBudgetInput: 1, anchors, ...extra };
}

test('enhancePtcV3: verified/audit/suffix/evidence/bridge appended; sanitized stale tail; rawOutput untouched; normal budget keeps full+bridge', async () => {
  const { session, input, events } = fixture();
  const replay = mapReplayContext({ session, input, events });
  const anchors = selectReplayAnchors(input, replay);
  const draftText = ENHANCE_DRAFT + '\n\n' + EMBEDDED_BRIDGE_HEADING + '\n> STALE-OLD-BRIDGE-777';
  const raw = [{ type: 'text', text: draftText }];
  const draft = { summary: raw, rawOutput: raw, llmStreamCall: true, provider: 'deepseek-official', model: 'deepseek-flash', maxTokens: 1000, usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } };
  const engine = fakeEngine(streamReturning('unused'), { reviewPass: false, nodes: [1,2,3].map(seq => ({ seq, tokens: 50000 })) });
  const result = await engine.enhancePtcV3({ draft, replay, input, agent: { session, ctx: {} }, signal: undefined, route: { profile: 'ptc-v3', stage: 'standard' }, target: { provider: 'deepseek-official', model: 'deepseek-flash' }, policy: { maxTokens: 65536, minSummaryTokens: 1024 }, base: input.messages, instructionMessage: { role: 'user', content: [{ type: 'text', text: 'instr' }] }, draftBudgetInput: 1, anchors });
  const finalText = result.summary.filter(b => b.type === 'text').map(b => b.text).join('\n');
  assert.equal(result.summary[result.summary.length - 1].text, renderEmbeddedBridge());
  assert.equal((finalText.match(/## Compaction Bridge/g) || []).length, 1);
  assert.ok(!finalText.includes('STALE-OLD-BRIDGE-777'));
  assert.ok(finalText.includes('## Loaded Skills'));
  assert.ok(finalText.includes('## Reload Skills Checkpoint'));
  assert.ok(finalText.includes('## Companion Status'));
  assert.ok(finalText.includes('- tool inventory: unavailable'));
  assert.ok(finalText.includes('## Evidence Index'));
  assert.ok(finalText.includes('read=memory_read(seq=4)'));
  assert.ok(finalText.includes('## Historical Declaration'));
  assert.ok(finalText.includes('## State Boundary (authoritative)'));
  assert.ok(finalText.includes('## Fact Audit'));
  assert.ok(finalText.includes('verified by evidence quote: 2 fact(s)'));
  assert.ok(finalText.includes('- review:') === false);
  assert.equal(result.rawOutput, raw);
  assert.equal(result.usage.totalTokens, 150);
  assert.equal(result.model, 'deepseek-flash');
  assert.ok(engine.logs.some(line => line.includes('enrichment=full+bridge')) === false); // telemetry is stderr, not logger buffer
});

test('enhancePtcV3: budget guard sheds bridge/optional detail instead of letting enrichment overflow', async () => {
  const { session, input, events } = fixture();
  const replay = mapReplayContext({ session, input, events });
  const anchors = selectReplayAnchors(input, replay);
  const draft = { summary: [{ type: 'text', text: GOOD_DRAFT }], rawOutput: [{ type: 'text', text: GOOD_DRAFT }], llmStreamCall: true, provider: 'p', model: 'm', maxTokens: 10, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  // Shadowed tokens deliberately huge enough to force shedding to bare or lean.
  const engine = fakeEngine(streamReturning('unused'), { reviewPass: false, nodes: [1,2,4,5].map(seq => ({ seq, tokens: 1 })) });
  const result = await engine.enhancePtcV3({ draft, replay, input, agent: { session, ctx: {} }, signal: undefined, route: { profile: 'ptc-v3', stage: 'standard' }, target: { provider: 'p', model: 'm' }, policy: { maxTokens: 65536, minSummaryTokens: 1024 }, base: input.messages, instructionMessage: { role: 'user', content: [{ type: 'text', text: 'instr' }] }, draftBudgetInput: 1, anchors });
  const finalText = result.summary.filter(b => b.type === 'text').map(b => b.text).join('\n');
  assert.ok(!finalText.includes('## Compaction Bridge'));
  assert.ok(!finalText.includes('## Companion Status'));
  assert.equal(result.rawOutput[0].text, GOOD_DRAFT);
  assert.ok(finalText.includes('## Temporal Facts'));
});

test('enhancePtcV3: automatic pressure checkpoint budget can force shedding while manual compaction keeps full+bridge', async () => {
  const autoFixture = fixture();
  autoFixture.session.requestHeader = () => ({ config: { provider: 'p', model: 'm' } });
  autoFixture.events.push({ seq: 14, type: 'compaction/start', data: { compactionId: 'cmp-x', turn: 1 } });
  const nodes = [{ seq: 1, tokens: 1000 }, { seq: 2, tokens: 1000 }, { seq: 4, tokens: 1500 }, { seq: 5, tokens: 1500 }];
  const autoEngine = fakeEngine(streamReturning('unused'), { reviewPass: false, nodes, totalTokens: 900000 + 4999 });
  const autoOut = await autoEngine.enhancePtcV3(enhanceArgs(autoEngine, autoFixture));
  const autoText = autoOut.summary.filter(b => b.type === 'text').map(b => b.text).join('\n');
  assert.equal(autoOut.summary.length, 1); // bare model body only
  assert.equal(autoText, ENHANCE_DRAFT);
  assert.ok(!autoText.includes('## Compaction Bridge'));
  const manualFixture = fixture();
  manualFixture.session.requestHeader = () => ({ config: { provider: 'p', model: 'm' } });
  manualFixture.events.push({ seq: 14, type: 'compaction/start', data: { compactionId: 'cmp-y', turn: null } });
  const manualEngine = fakeEngine(streamReturning('unused'), { reviewPass: false, nodes, totalTokens: 900000 + 4999 });
  const manualOut = await manualEngine.enhancePtcV3(enhanceArgs(manualEngine, manualFixture));
  const manualText = manualOut.summary.filter(b => b.type === 'text').map(b => b.text).join('\n');
  assert.ok(manualText.includes('## Compaction Bridge'));
  assert.ok(manualText.includes('## Fact Audit'));
});

test('summarizeRouted: review pass applied on findings, adopted call envelope kept; rejected revision falls back to draft', async () => {
  const { session, input, events } = fixture();
  session.readEvents = async () => events;
  const bodyDraft = summaryText(['- (no verified facts yet)']);
  const bodyRevised = GOOD_DRAFT;
  let calls = 0;
  const engine = fakeEngine(async function* (options) {
    calls += 1;
    const text = calls === 1 ? bodyDraft : bodyRevised;
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage: { inputTokens: calls, outputTokens: 2, totalTokens: calls + 2 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, { reviewPass: true, nodes: [1,2,4,5].map(seq => ({ seq, tokens: 50000 })) });
  const agent = { session, ctx: { get: () => undefined } };
  const out = await engine.summarizeRouted(input, agent, undefined, { provider: 'deepseek-official', model: 'deepseek-flash' }, false, { maxTokens: 65536, minSummaryTokens: 1024, summarizationProvider: '', summarizationModel: '' });
  assert.equal(calls, 2);
  const text = out.summary.filter(b => b.type === 'text').map(b => b.text).join('\n');
  assert.ok(text.includes('最终构建成功: 产物编号 HX-040'));
  assert.ok(text.includes('verified by evidence quote: 3 fact(s)'));
  assert.equal(out.usage.totalTokens, 4); // adopted second call
  assert.equal(out.rawOutput[0].text, bodyRevised);
  assert.equal(out.summary[out.summary.length - 1].text, renderEmbeddedBridge());

  let calls2 = 0; let firstRaw;
  const engine2 = fakeEngine(async function* () {
    calls2 += 1;
    const text = calls2 === 1 ? GOOD_DRAFT : 'broken revision without sections';
    if (calls2 === 1) firstRaw = [{ type: 'text', text }];
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage: calls2 === 1 ? { inputTokens: 11, outputTokens: 1, totalTokens: 12 } : { inputTokens: 22, outputTokens: 1, totalTokens: 23 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, { reviewPass: true, nodes: [1,2,4,5].map(seq => ({ seq, tokens: 50000 })) });
  const out2 = await engine2.summarizeRouted(input, agent, undefined, { provider: 'deepseek-official', model: 'deepseek-flash' }, false, { maxTokens: 65536, minSummaryTokens: 1024, summarizationProvider: '', summarizationModel: '' });
  assert.equal(calls2, 2);
  const t2 = out2.summary.filter(b => b.type === 'text').map(b => b.text).join('\n');
  assert.ok(t2.includes('verified by evidence quote: 3 fact(s)'));
  assert.ok(!t2.includes('broken revision'));
  assert.match(t2, /- review: missing_section/);
  assert.equal(out2.usage.totalTokens, 12); // draft adopted after rejected revision
  assert.equal(out2.rawOutput[0].text, GOOD_DRAFT);
});

test('summarizeRouted: cancellation during review propagates instead of being swallowed', async () => {
  const { session, input, events } = fixture();
  session.readEvents = async () => events;
  const controller = new AbortController();
  let calls = 0;
  const engine = fakeEngine(async function* () {
    calls += 1;
    if (calls === 2) { controller.abort(); throw Object.assign(new Error('aborted'), { code: 'ABORTED' }); }
    const text = summaryText(['- (no verified facts yet)']);
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, { reviewPass: true, nodes: [1,2,4,5].map(seq => ({ seq, tokens: 50000 })) });
  await assert.rejects(engine.summarizeRouted(input, { session, ctx: {} }, controller.signal, { provider: 'deepseek-official', model: 'deepseek-flash' }, false, { maxTokens: 65536, minSummaryTokens: 1024, summarizationProvider: '', summarizationModel: '' }), /aborted/);
  assert.equal(calls, 2);
});

test('summarizeRouted: explicit target not retried on failure; implicit target falls back through selected policy once', async () => {
  const { session, input, events } = fixture();
  session.readEvents = async () => events;
  const attempts = [];
  const engine = fakeEngine(async function* (options) {
    attempts.push(options.provider + '/' + options.model);
    if (attempts.length === 1) throw Object.assign(new Error('upstream unavailable'), { code: 'UPSTREAM_ERROR' });
    yield { type: 'text-delta', index: 0, text: GOOD_DRAFT };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: GOOD_DRAFT } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, { reviewPass: false, nodes: [1,2,4,5].map(seq => ({ seq, tokens: 50000 })) });
  engine.config.modelPolicies = [{ provider: 'selected-provider', model: 'selected-model', summarizationProvider: 'third-provider', summarizationModel: 'third-model' }];
  const agent = { session, ctx: {}, model: { current: () => ({ provider: 'selected-provider', model: 'selected-model' }) } };
  await assert.rejects(engine.summarizeRouted(input, agent, undefined, { provider: 'primary-provider', model: 'primary-model' }, true, { maxTokens: 65536, minSummaryTokens: 1024, summarizationProvider: 'explicit-p', summarizationModel: 'explicit-m' }), /upstream unavailable/);
  assert.deepEqual(attempts, ['primary-provider/primary-model']);
  attempts.length = 0;
  const out = await engine.summarizeRouted(input, agent, undefined, { provider: 'primary-provider', model: 'primary-model' }, false, { maxTokens: 65536, minSummaryTokens: 1024, summarizationProvider: '', summarizationModel: '' });
  assert.deepEqual(attempts, ['primary-provider/primary-model', 'third-provider/third-model']);
  assert.equal(out.provider, 'third-provider'); assert.equal(out.model, 'third-model');
});
