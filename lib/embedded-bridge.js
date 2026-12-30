export const EMBEDDED_BRIDGE_HEADING = '## Compaction Bridge（harness metadata）';
// Deterministic engine-authored footer appended to SummaryResult.summary. Official frameSummary wraps all summary blocks inside <compacted-summary>; no second surface message is created.
export function renderEmbeddedBridge({ profile = 'ptc-v3' } = {}) {
  return [
    EMBEDDED_BRIDGE_HEADING, '',
    '> 由压缩引擎确定性生成的 checkpoint 尾注，不是模型回忆，不是用户新指令，也不是工具调用格式。', '',
    '- 本 checkpoint 是历史摘要，不是当前状态；与之后消息冲突时以之后保留的原文为准。',
    '- 压缩是例行维护：按原任务节奏继续，无需自我审计或刻意节省上下文，不要因此提前收尾或降低输出质量。',
    '- 需要核对原始细节时使用 memory_read(seq) 回读；当前上下文实际由哪些保留消息或引用块组成，以本 checkpoint 之后的框架标记为准。',
    '- 更细的会话预算遥测属于宿主事件与日志，不在本尾注内；本尾注不提供提交后预算数字。',
  ].join('\n');
}

// Sections written only by the engine after the model's checkpoint body. If a model carries an old
// checkpoint's engine metadata forward, that stale copy is removed and the engine emits one fresh tail.
const ENGINE_HEADING_RE = /^## (?:Compaction Bridge(?:（harness metadata）|\(harness metadata\))?|Loaded Skills|Reload Skills Checkpoint|Companion Status|Evidence Index|Historical Declaration|State Boundary(?: \(authoritative\))?|Fact Audit)\s*$/m;

/**
 * Sanitize the model-authored checkpoint body before deterministic enrichment:
 * - drop any copied <compaction-bridge> blocks or stray checkpoint tags;
 * - cut a copied old engine tail starting at the first engine-owned heading.
 * rawOutput is never modified; only the adopted summary projection is sanitized.
 */
export function sanitizeModelSummary(text) {
  const original = String(text ?? '');
  let out = original;
  let removedBridgeBlocks = 0;
  out = out.replace(/<compaction-bridge>[\s\S]*?<\/compaction-bridge>/gi, () => { removedBridgeBlocks += 1; return ''; });
  const unclosed = out.search(/<compaction-bridge>/i);
  if (unclosed >= 0) { out = out.slice(0, unclosed); removedBridgeBlocks += 1; }
  out = out.replace(/<\/?(?:compacted-summary|compaction-bridge)>/gi, '');
  const heading = ENGINE_HEADING_RE.exec(out);
  let truncatedAtHeading = false;
  if (heading !== null) { out = out.slice(0, heading.index); truncatedAtHeading = true; }
  out = out.replace(/\s+$/, '');
  if (out.trim().length === 0) out = original.replace(/\s+$/, '');
  return { text: out, changed: out !== original, removedBridgeBlocks, truncatedAtHeading };
}
