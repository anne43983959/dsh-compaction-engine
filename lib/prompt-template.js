const PLACEHOLDER_RE = /\{\{([a-z_]+)\}\}/g;
export const PTC_PLACEHOLDERS = Object.freeze(['language_rule', 'topology', 'timeline_anchors', 'evidence_pointers']);
export class PromptTemplateError extends Error { constructor(message) { super(message); this.name='PromptTemplateError'; this.code='COMPACTION_PROMPT_TEMPLATE_INVALID'; } }
export function renderPromptTemplate(template, values, allowed = PTC_PLACEHOLDERS) {
  if (typeof template !== 'string' || template.length === 0) throw new PromptTemplateError('prompt template is empty');
  const allow = new Set(allowed);
  const out = template.replace(PLACEHOLDER_RE, (_, name) => {
    if (!allow.has(name)) throw new PromptTemplateError('unknown placeholder: ' + name);
    if (!Object.prototype.hasOwnProperty.call(values, name)) throw new PromptTemplateError('missing placeholder value: ' + name);
    return String(values[name] ?? '');
  });
  if (out.includes('{{') || out.includes('}}')) throw new PromptTemplateError('unresolved placeholder syntax remains after rendering');
  return out;
}
