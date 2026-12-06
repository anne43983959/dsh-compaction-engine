import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPtcInstruction,
  collectCompactionLineage,
  renderCompactionTopology,
  COMPACTION_TOPOLOGY_RULES,
} from '../v3.js';

function fakeSession(events) {
  return { seq: events.length, eventAt: (seq) => events[seq] };
}

const events = [];
events[0] = { type: 'session', data: {} };
events[10] = { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'original' }] } };
events[16] = { type: 'compaction/summary', data: { compactionId: 'c1', shadowedRange: { start: 10, end: 15 }, shadowedTokenCount: 1234567 } };
events[17] = { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'summary one' }], source: { kind: 'compact-checkpoint', compactionId: 'c1' } } };
events[26] = { type: 'compaction/summary', data: { compactionId: 'c2', shadowedRange: { start: 10, end: 25 }, shadowedTokenCount: 500 } };
events[27] = { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'summary two' }], source: { kind: 'compact-checkpoint', compactionId: 'c2' } } };
const session = fakeSession(events);

test('lineage numbers each summary by generation', () => {
  const lineage = collectCompactionLineage(session, 28);
  assert.equal(lineage.length, 2);
  assert.equal(lineage[0].seq, 17);
  assert.equal(lineage[0].generation, 1);
  assert.equal(lineage[1].seq, 27);
  assert.equal(lineage[1].generation, 2);
});

test('lineage ignores checkpoints after the historical cutoff', () => {
  const lineage = collectCompactionLineage(session, 20);
  assert.equal(lineage.length, 1);
  assert.equal(lineage[0].generation, 1);
});

test('topology names generation, range and tokens', () => {
  const text = renderCompactionTopology(collectCompactionLineage(session, 28), 28);
  assert.match(text, /## This Compaction's Span/);
  assert.ok(text.includes('gen1 checkpoint @ seq=17 (covers seq 10–15, 1,234,567 tokens)'));
  assert.ok(text.includes('gen2 checkpoint @ seq=27 (covers seq 10–25, 500 tokens)'));
  assert.match(text, /merge-only/);
});

test('empty lineage states that all material is fresh', () => {
  const text = renderCompactionTopology([], 28);
  assert.match(text, /no checkpoint inside the historical region; all material is fresh/);
});

test('PTC instruction always carries the topology rules', () => {
  const text = buildPtcInstruction({ language: 'en' });
  assert.ok(text.includes(COMPACTION_TOPOLOGY_RULES));
  assert.match(text, /Never emit <compaction-bridge> or <compacted-summary> tags yourself\./);
  assert.doesNotMatch(text, /## This Compaction's Span/);
});

test('PTC instruction embeds the per-call span when given', () => {
  const topology = renderCompactionTopology(collectCompactionLineage(session, 28), 28);
  const text = buildPtcInstruction({ language: 'en', topology });
  assert.match(text, /## This Compaction's Span/);
  assert.match(text, /gen2 checkpoint @ seq=27/);
});
