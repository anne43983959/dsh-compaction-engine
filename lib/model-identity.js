// r0.4.0 v3.2 model identity recognizer; adaptation metadata updated for active routed summary prompts.
// Pure: callers supply paths/file reads via loadLexicon; no session state and no payload reads here.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const DEFAULT_LEXICON_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../prompts/model-keywords-v3.json');
export function loadLexicon(file = DEFAULT_LEXICON_PATH) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function normVersion(raw) { return raw.replace(/^v/, '').split('.').map((p) => p.replace(/^0+(?=\d)/, '') || '0').join('.'); }
function tokensOf(value) {
  const s = String(value).normalize('NFKC').trim().toLowerCase();
  if (!s) return { tokens: [], invalid: 'empty-name' };
  // Only declared ASCII model syntax is accepted; do not silently drop unknown characters.
  if (!/^[a-z0-9.\s_\-/:@]+$/.test(s)) return { tokens: [], invalid: 'unsupported-character-or-script' };
  const tokens = [...s.matchAll(/v?\d+(?:\.\d+)*|[a-z]+/g)].map((m) => ({ raw: m[0], numeric: /^v?\d+(?:\.\d+)*$/.test(m[0]) }));
  const leftover = s.replace(/v?\d+(?:\.\d+)*|[a-z]+/g, '').replace(/[\s_\-/:@.]+/g, '');
  if (leftover.length || tokens.length === 0) return { tokens, invalid: 'unrecognized-residual-syntax' };
  return { tokens, invalid: null };
}
/** Recognize one model string. Brand first; fallback returns raw lowercased input. */
export function parseModelName(value, lexicon) {
  const input = String(value ?? '').normalize('NFKC').trim();
  const scanned = tokensOf(input);
  const toks = scanned.tokens, w = toks.map((t) => t.raw);
  const fail = (reason) => ({ ok: false, input, canonical: null, reasons: [reason], tokens: w });
  if (scanned.invalid) return fail(scanned.invalid);
  // DeepSeek: identify the vendor brand only; intentionally collapse all model names/generations to one route key.
  if (w[0] === 'deepseek') return { ok: true, input, brand: 'deepseek', granularity: 'brand-only', modelName: null, canonical: 'deepseek', payloadRouteKey: 'deepseek', tokens: w };
  // ChatGPT / gpt: preserve original brand -> generation -> model-name order and every model token.
  if (w[0] === 'gpt' || w[0] === 'chatgpt') {
    if (toks.length < 3) return fail('no-generation-or-model');
    if (!toks[1].numeric) return fail('no-generation-after-gpt-brand');
    const model = w.slice(2);
    if (!model.every((x) => /^[a-z][a-z]*$/.test(x))) return fail('nonstandard-or-ambiguous-model-token');
    if (model.some((x) => x.length === 1)) return fail('legacy-glued-variant-fallback');
    const generation = normVersion(w[1]);
    return { ok: true, input, brand: 'gpt', generation, modelName: model.join('-'), canonical: 'gpt-' + generation + '-' + model.join('-'), payloadRouteKey: 'gpt-' + generation + '-' + model.join('-'), tokens: w };
  }
  // Gemini: original vendor order is already brand -> generation -> complete model name.
  if (w[0] === 'gemini') {
    if (toks.length < 3 || !toks[1].numeric) return fail('not-gemini-brand-generation-model-form');
    if (!/^[a-z][a-z]*$/.test(w[2])) return fail('nonstandard-gemini-model-start');
    const generation = normVersion(w[1]);
    // All remaining tokens (including numeric date parts and modifiers) belong to the model name.
    return { ok: true, input, brand: 'gemini', generation, modelName: w.slice(2).join('-'), canonical: 'gemini-' + generation + '-' + w.slice(2).join('-'), payloadRouteKey: 'gemini', payloadGroupGranularity: 'brand-shared', tokens: w };
  }
  // Claude: recognize official brand-family-version[-snapshot] and display brand family version.
  if (w[0] === 'claude') {
    const canon = new Map();
    for (const family of lexicon.brands.Claude.officialFamilies) canon.set(family, family);
    for (const [alias, target] of Object.entries(lexicon.brands.Claude.acceptedInputAliases || {})) canon.set(alias, target);
    const hits = w.map((x, i) => ({ x, i })).filter((h) => canon.has(h.x));
    if (hits.length !== 1) return fail(hits.length ? 'multiple-claude-families' : 'unknown-claude-family');
    const hit = hits[0];
    if (toks.some((t) => !t.numeric && t.raw !== 'claude' && t.raw !== hit.x)) return fail('unknown-claude-residual-token');
    let before = toks.slice(1, hit.i), after = toks.slice(hit.i + 1);
    if (!before.every((t) => t.numeric) || !after.every((t) => t.numeric)) return fail('non-numeric-claude-generation');
    let snapshot = null;
    if (after.length && /^20\d{6}$/.test(after[after.length - 1].raw)) snapshot = after.pop().raw;
    let versionTokens;
    if (before.length && !after.length) versionTokens = before;
    else if (!before.length && after.length) versionTokens = after;
    else return fail(before.length ? 'ambiguous-claude-version-groups' : 'missing-claude-generation');
    if (versionTokens.length < 1 || versionTokens.length > 2) return fail('unsupported-claude-generation-arity');
    if (versionTokens.some((t) => /^v/i.test(t.raw))) return fail('claude-v-prefix-not-supported');
    if (versionTokens.length > 1 && versionTokens.some((t) => t.raw.includes('.'))) return fail('mixed-dotted-claude-version-pieces');
    const generation = normVersion(versionTokens.map((t) => t.raw).join('.'));
    const family = canon.get(hit.x);
    return { ok: true, input, brand: 'claude', generation, modelName: family, ...(snapshot ? { snapshot } : {}), canonical: 'claude-' + generation + '-' + family + (snapshot ? '-' + snapshot : ''), payloadRouteKey: 'claude', payloadGroupGranularity: 'brand-shared-active', tokens: w };
  }
  return fail('unknown-brand');
}
/** Resolve display name first (official Host catalog fallback already materialized in it); raw wire ID is fallback only. Recognition is case-insensitive. */
export function canonicalizeModelIdentity({ wireId, displayName = null, lexicon = loadLexicon() }) {
  if (typeof wireId !== 'string' || !wireId.trim()) throw new TypeError('wireId must be non-empty');
  const wire = wireId.trim();
  const hasDisplay = typeof displayName === 'string' && displayName.trim() !== '';
  const fromDisplay = hasDisplay ? parseModelName(displayName.trim(), lexicon) : null;
  // Display is highest priority. A raw alias that parses differently is expected, not a conflict.
  if (fromDisplay?.ok) return { ok: true, mode: 'display-primary', routeKey: fromDisplay.canonical, recognizedModelKey: fromDisplay.canonical, payloadRouteKey: fromDisplay.payloadRouteKey, brand: fromDisplay.brand, wireId: wire, effectiveDisplayName: displayName.trim(), source: 'effective-display-name', parsed: fromDisplay };
  const fromWire = parseModelName(wire, lexicon);
  if (fromWire.ok) return { ok: true, mode: 'wire-fallback', routeKey: fromWire.canonical, recognizedModelKey: fromWire.canonical, payloadRouteKey: fromWire.payloadRouteKey, brand: fromWire.brand, wireId: wire, effectiveDisplayName: hasDisplay ? displayName.trim() : null, source: hasDisplay ? 'display-unrecognized-fallback-to-wire-id' : 'no-display-name-fallback-to-wire-id', parsed: fromWire, displayAttempt: fromDisplay };
  const fallback = wire.normalize('NFKC').toLowerCase();
  return { ok: true, mode: 'fallback-raw', routeKey: fallback, recognizedModelKey: null, payloadRouteKey: fallback, brand: null, wireId: wire, effectiveDisplayName: hasDisplay ? displayName.trim() : null, source: 'unrecognized-display-and-wire-raw-fallback', parsed: null, wireReasons: fromWire.reasons, displayReasons: fromDisplay?.reasons || null };
}
