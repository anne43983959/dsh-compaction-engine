// rc2 replay-only context mapping for ptc-v3 enhancements.
// The official SummarizationInput.messages is the sole authoritative replay: anchors, evidence pointers,
// topology and fact verification only ever consult messages that are actually present in that replay.
// Session events are read as one immutable snapshot via session.readEvents() (no deprecated eventAt reads).
import {
  selectAnchorEntries, renderAnchors, renderPointers, buildEvidenceIndex,
  detectSummaryLanguage, validateAndCorrectTemporalFacts, estimateInputTokens,
} from './v3.js';

export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text').map(block => block.text).join('\n');
}

/** Immutable event snapshot. rc2 uses async readEvents(); legacy shapes are tolerated for offline fixtures. */
export async function readEventsSnapshot(session) {
  if (typeof session?.readEvents === 'function') {
    const events = await session.readEvents();
    if (Array.isArray(events)) return events;
  }
  if (typeof session?.snapshotEvents === 'function') {
    const events = session.snapshotEvents();
    if (Array.isArray(events)) return events;
  }
  const out = [];
  const total = Number(session?.seq ?? 0);
  for (let seq = 0; seq < total; seq += 1) {
    const event = session?.eventAt?.(seq);
    if (event !== undefined) out.push(event);
  }
  return out;
}

function deriveForEvent(session, event) {
  try {
    if (typeof session?.deriveEventMessage === 'function') {
      const message = session.deriveEventMessage(event);
      if (message !== null && typeof message === 'object') return message;
      if (message === null) return null;
    }
  } catch { /* fall through to raw event data */ }
  if (event?.type === 'user/message') return event.data ?? null;
  if (event?.type === 'system/message' || event?.type === 'developer/message' || event?.type === 'assistant/message' || event?.type === 'tool/result') {
    return event.data?.message ?? null;
  }
  return null;
}

function skillNameFromArguments(args) {
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return ''; } }
  return typeof args?.name === 'string' ? args.name : '';
}

/** Skills actually loaded through successful tool calls anywhere in the snapshot, bounded to unique names. */
export function collectLoadedSkills(events) {
  const list = Array.isArray(events) ? events : [];
  const failedCalls = new Set();
  for (const event of list) {
    if (event?.type !== 'tool/result') continue;
    const failed = (event.data?.isError ?? event.data?.message?.isError) === true;
    if (!failed) continue;
    const id = event.data?.toolCallId ?? event.data?.message?.toolCallId;
    if (typeof id === 'string') failedCalls.add(id);
  }
  const names = []; const seen = new Set();
  for (const event of list) {
    if (event?.type !== 'tool/call' && event?.type !== 'tool/ptc-dispatch') continue;
    if (event.data?.name !== 'skill') continue;
    // PTC nested dispatches carry their own isError; root tool calls are matched to tool/result.isError.
    if (event.type === 'tool/ptc-dispatch' && event.data?.isError === true) continue;
    if (event.type === 'tool/call' && failedCalls.has(event.data?.callId)) continue;
    const name = skillNameFromArguments(event.data?.arguments);
    if (name.length > 0 && !seen.has(name)) { seen.add(name); names.push(name); }
  }
  return names;
}

export function renderReloadCheckpoint(names) {
  const list = Array.isArray(names) ? names : [];
  return ['## Reload Skills Checkpoint', list.length === 0 ? '- no previously loaded skill needs reloading' : list.map(name => '- reload required: ' + name).join('\n')].join('\n');
}

export function formatCompanionStatus(status) {
  const lines = ['- tool inventory: ' + status.toolInventory];
  if (status.toolInventory === 'available') {
    if (Array.isArray(status.selected)) lines.push('- selected: ' + status.selected.length + ' tools' + (status.selected.length === 0 ? '' : ' (' + status.selected.join(', ') + ')'));
    if (Array.isArray(status.required)) lines.push('- required: ' + (status.required.length === 0 ? '(none)' : status.required.join(', ')));
    if (status.capacity !== undefined) lines.push('- capacity: ' + status.capacity + '; headroom: ' + (status.headroom ?? '?') + '; autoUnloadMax: ' + (status.autoUnloadMax ?? '?') + '; exceptionLatched: ' + (status.exceptionLatched ?? '?'));
  } else if (status.reason !== undefined) {
    lines.push('- reason: ' + String(status.reason).slice(0, 300));
  }
  return lines.join('\n');
}

/**
 * Map every message of the official replay to its session seq using the stable message id and role.
 * Shortened tool results keep the original message id, so they still map to the tool/result event;
 * OMISSION_NOTE and any non-replay message carry no id and are skipped. Nothing is added back to the replay.
 */
export function mapReplayContext({ session, input, events }) {
  const snapshot = Array.isArray(events) ? events : [];
  const messages = Array.isArray(input?.messages) ? input.messages : [];
  const eventsBySeq = new Map();
  const derivedById = new Map();
  for (const event of snapshot) {
    if (!event || !Number.isInteger(event.seq)) continue;
    eventsBySeq.set(event.seq, event);
    const derived = deriveForEvent(session, event);
    if (derived && typeof derived === 'object' && typeof derived.id === 'string' && !derivedById.has(derived.id)) derivedById.set(derived.id, { event, derived });
  }
  const mapped = [];
  const usedSeqs = new Set();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object' || typeof message.id !== 'string') continue;
    const found = derivedById.get(message.id);
    if (!found) continue;
    if (found.derived?.role !== message.role) continue;
    if (usedSeqs.has(found.event.seq)) continue;
    usedSeqs.add(found.event.seq);
    const event = found.event;
    mapped.push({ index, seq: event.seq, event, message, meta: { seq: event.seq, turn: event.data?.turn, step: event.data?.step, type: event.type, role: message.role } });
  }
  const byId = new Map();
  for (const item of mapped) byId.set(item.message.id, item.meta);
  const messageIndex = { get(message) { return typeof message?.id === 'string' ? byId.get(message.id) : undefined; }, byId };

  const callNames = new Map();
  for (const event of snapshot) {
    if (event?.type === 'tool/call' && typeof event.data?.callId === 'string') callNames.set(event.data.callId, event.data.name);
    else if (event?.type === 'tool/ptc-dispatch' && typeof event.data?.subCallId === 'string') callNames.set(event.data.subCallId, event.data.name);
  }
  for (const item of mapped) {
    if (item.message.role !== 'assistant' || !Array.isArray(item.message.content)) continue;
    for (const block of item.message.content) {
      if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string' && !callNames.has(block.id)) callNames.set(block.id, block.name);
    }
  }
  const toolResults = new Map();
  for (const item of mapped) {
    if (item.message.role !== 'tool' || typeof item.message.toolCallId !== 'string') continue;
    const text = textOfContent(item.message.content);
    toolResults.set(item.message.toolCallId, { seq: item.seq, tool: callNames.get(item.message.toolCallId) ?? 'tool', text, isError: item.message.isError === true });
  }

  // Requests-scoped evidence view: only mapped seqs resolve, and message text is exactly what was sent
  // (possibly a shortened tool result or projected message). Omitted/shortened-away content cannot verify facts.
  const adjustedBySeq = new Map();
  for (const item of mapped) {
    const event = item.event;
    const adjusted = event.type === 'user/message'
      ? { ...event, data: item.message }
      : { ...event, data: { ...(event.data ?? {}), message: item.message } };
    adjustedBySeq.set(item.seq, adjusted);
  }
  let maxSeq = -1;
  for (const item of mapped) if (item.seq > maxSeq) maxSeq = item.seq;
  const scopedSession = { seq: maxSeq + 1, eventAt(seq) { return adjustedBySeq.get(seq); }, includedSeqs: new Set(adjustedBySeq.keys()) };
  const surfaceNodes = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : [];
  return {
    mapped, events: snapshot, eventsBySeq, derivedById, messageIndex, toolResults, scopedSession, surfaceNodes,
    includedSeqs: new Set(mapped.map(item => item.seq)),
    bySeq: new Map(mapped.map(item => [item.seq, item])),
    latestSessionSeq: snapshot.length === 0 ? Number(session?.seq ?? 0) - 1 : Math.max(...snapshot.map(event => Number.isInteger(event.seq) ? event.seq : 0)),
  };
}

/** Timeline anchors / evidence pointers computed strictly from messages present in this replay. */
export function selectReplayAnchors(input, replay) {
  return selectAnchorEntries(input, replay.messageIndex, replay.toolResults);
}

export function languageForReplay(replay, fallbackMessages = []) {
  const userTexts = replay.mapped.filter(item => item.message.role === 'user' && item.message.source?.kind === 'user').map(item => textOfContent(item.message.content).trim()).filter(text => text.length > 0);
  if (userTexts.length > 0) return detectSummaryLanguage(userTexts);
  const all = replay.mapped.map(item => textOfContent(item.message.content)).filter(text => text.trim().length > 0);
  if (all.length > 0) return detectSummaryLanguage(all);
  return detectSummaryLanguage((Array.isArray(fallbackMessages) ? fallbackMessages : []).map(message => textOfContent(message?.content)));
}

/**
 * Checkpoints whose replacement message is actually inside this replay, with generation derived from
 * compaction/summary.shadowedSeqs membership (never numeric start..end ranges: 040 ranges are surface pairs).
 */
export function collectReplayLineage(replay) {
  const summaries = new Map();
  for (const event of replay.events) {
    if (event?.type !== 'compaction/summary') continue;
    const data = event.data ?? {};
    if (typeof data.compactionId !== 'string') continue;
    summaries.set(data.compactionId, { seqs: Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.filter(Number.isInteger) : [], tokens: data.shadowedTokenCount });
  }
  const all = [];
  for (const event of replay.events) {
    if (event?.type !== 'user/message') continue;
    const source = event.data?.source;
    if (source?.kind !== 'compact-checkpoint' || typeof source.compactionId !== 'string') continue;
    const info = summaries.get(source.compactionId);
    if (info === undefined) continue;
    all.push({ seq: event.seq, compactionId: source.compactionId, shadowedSeqs: info.seqs, tokens: info.tokens });
  }
  const memo = new Map();
  const generationOf = (entry, stack = new Set()) => {
    if (memo.has(entry.compactionId)) return memo.get(entry.compactionId);
    if (stack.has(entry.compactionId)) return 1;
    stack.add(entry.compactionId);
    let best = 0;
    for (const other of all) {
      if (other.compactionId === entry.compactionId) continue;
      if (!entry.shadowedSeqs.includes(other.seq)) continue;
      best = Math.max(best, generationOf(other, stack));
    }
    stack.delete(entry.compactionId);
    const value = 1 + best;
    memo.set(entry.compactionId, value);
    return value;
  };
  return all.filter(entry => replay.includedSeqs.has(entry.seq)).map(entry => ({ ...entry, generation: generationOf(entry) })).sort((a, b) => a.seq - b.seq);
}

export function renderReplayTopology(replay, lineage) {
  const list = Array.isArray(lineage) ? lineage : [];
  const lines = ["## This Compaction's Span (metadata, not history)"];
  if (replay.mapped.length === 0) {
    lines.push('- this 040 replay contains no map-able historical message');
  } else {
    const first = replay.mapped[0]; const last = replay.mapped[replay.mapped.length - 1];
    lines.push('- this 040 replay contains ' + replay.mapped.length + ' message(s): first seq=' + first.seq + ', last seq=' + last.seq + ' (replay order)');
  }
  lines.push('- 040 replays only the historical messages provided in this request; no retained current tail is appended to this replay');
  if (list.length === 0) {
    lines.push('- no checkpoint inside the replayed history; all replayed material is fresh');
  } else {
    lines.push('- already summarized inside the replayed history:');
    for (const entry of list) {
      const tokens = typeof entry.tokens === 'number' ? ', ' + entry.tokens.toLocaleString('en-US') + ' tokens' : '';
      lines.push('  - gen' + entry.generation + ' checkpoint @ seq=' + entry.seq + ' (shadowed ' + entry.shadowedSeqs.length + ' node(s)' + tokens + ')');
    }
    lines.push('- material inside those earlier checkpoint spans is merge-only; everything else in the replay is fresh');
  }
  lines.push('- messages remaining on the session surface outside this replay are current context, not history for this checkpoint');
  return lines.join('\n');
}

/** Deterministic state metadata computed from the surface snapshot, without assuming numeric seq order. */
export function renderReplayStateBoundary(replay, session) {
  const surface = replay.surfaceNodes.length > 0 ? replay.surfaceNodes : replay.mapped.map(item => item.seq);
  const positions = [];
  for (const item of replay.mapped) { const p = surface.indexOf(item.seq); if (p >= 0) positions.push(p); }
  const lastPos = positions.length === 0 ? -1 : Math.max(...positions);
  const tailSeqs = lastPos < 0 ? [] : surface.slice(lastPos + 1);
  let lastAssistant; let lastUser;
  for (const seq of tailSeqs) {
    const event = replay.eventsBySeq.get(seq);
    if (!event) continue;
    const message = deriveForEvent(session, event);
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'assistant') lastAssistant = { seq, message };
    else if (message.role === 'user') lastUser = { seq, message };
  }
  const lines = [
    '## State Boundary (authoritative)',
    '- summaryScope: history only (the messages replayed in this summarization request)',
    '- replay: ' + replay.mapped.length + ' mapped message(s)' + (replay.mapped.length > 0 ? ' from seq=' + replay.mapped[0].seq + ' to seq=' + replay.mapped[replay.mapped.length - 1].seq + ' in replay order' : ''),
    '- session snapshot: latest event seq=' + replay.latestSessionSeq + ', surface nodes=' + surface.length,
    '- surface nodes after the replayed span: ' + tailSeqs.length,
  ];
  if (lastAssistant !== undefined) lines.push('- last retained assistant after replay: seq=' + lastAssistant.seq);
  if (lastUser !== undefined) lines.push('- last retained user after replay: seq=' + lastUser.seq);
  lines.push('- currentAction: ' + (tailSeqs.length === 0
    ? 'no surface nodes remain after the replayed span at snapshot time; treat this checkpoint as the latest history'
    : 'surface nodes after the replayed span are un-summarized originals; do not treat them as historical checkpoint facts'));
  return lines.join('\n');
}

export { renderAnchors, renderPointers, buildEvidenceIndex, validateAndCorrectTemporalFacts, estimateInputTokens };
