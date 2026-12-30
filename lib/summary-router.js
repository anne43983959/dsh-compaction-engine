// Stateless, per-call summary prompt routing for dsh-compaction-engine-040.
// Local semantics are adapted from dsh-custom-prompt-injection-v2 (manual-first exact routing,
// display-name-first recognition, no raw fallback for a set-but-unrecognized display name).
// Unlike that plugin there is NO Runtime/snapshot cache: every call reads the needed files again.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { canonicalizeModelIdentity } from './model-identity.js';
import { HOST_GENERIC_INSTRUCTION } from './host-generic.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_ROUTING_ROOT = path.resolve(HERE, '../prompts');
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
const RESERVED_PROVIDER = '__EXAMPLE_SUPPLIER_ROUTE_NEVER_REGISTERED__';
const RESERVED_MODEL = '__EXAMPLE_REQUEST_MODEL_ID_NEVER_SENT__';
const PROFILES = new Set(['ptc-v3', 'host-generic', 'generic']);
export class SummaryRoutingError extends Error {
  constructor(code, message) { super(message); this.name = 'SummaryRoutingError'; this.code = code; }
}
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
function fail(code, message, issues) { const e = new SummaryRoutingError(code, message + (issues?.length ? ': ' + issues.join('; ') : '')); if (issues) e.issues = issues; throw e; }
function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function safeChild(root, relative, allowSelf = false) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) throw new Error('path must be relative');
  const abs = path.resolve(root, relative); const rel = path.relative(root, abs);
  if ((!rel && !allowSelf) || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path escapes routing root');
  return abs;
}
function plainFile(name) { return typeof name === 'string' && FILE_RE.test(name); }
function regularFile(file) { try { const st = fs.lstatSync(file); return st.isFile() && !st.isSymbolicLink(); } catch { return false; } }
function readUtf8(file, code, maxBytes) {
  let buf; try { buf = fs.readFileSync(file); } catch (e) { fail(code, 'cannot read ' + file + ': ' + e.message); }
  if (maxBytes !== undefined && buf.length > maxBytes) fail(code, file + ' exceeds maxPromptBytes ' + maxBytes + ' (got ' + buf.length + ')');
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), bytes: buf.length, sha256: sha256(buf) }; }
  catch { fail(code, file + ' is not valid UTF-8'); }
}
function readJson(file, code, maxBytes=262144) { const { text } = readUtf8(file, code, maxBytes); try { return JSON.parse(text); } catch (e) { fail(code, 'invalid JSON in ' + file + ': ' + e.message); } }
function readManifest(root) {
  const m = readJson(path.join(root, 'runtime-manifest.json'), 'ROUTING_MANIFEST_INVALID');
  const issues = [];
  if (!isPlainObject(m)) fail('ROUTING_MANIFEST_INVALID', 'manifest must be object');
  if (m.schema !== 1) issues.push('schema must be 1');
  if (m.name !== 'dsh-compaction-engine-040/runtime-manifest') issues.push('unexpected manifest name');
  if (typeof m.version !== 'string' || !m.version) issues.push('version missing');
  if (!isPlainObject(m.files)) issues.push('files object missing');
  if (issues.length) fail('ROUTING_MANIFEST_INVALID', 'invalid runtime manifest', issues);
  let paths = {};
  try {
    for (const k of ['lexicon','standardTable','manualTable','promptDir']) { if (typeof m.files[k] !== 'string') throw new Error('files.' + k + ' missing'); paths[k] = safeChild(root, m.files[k], k === 'promptDir'); }
    if (!regularFile(paths.lexicon) || !regularFile(paths.standardTable) || !regularFile(paths.manualTable)) throw new Error('manifest target must be a regular non-symlink file');
    if (!fs.lstatSync(paths.promptDir).isDirectory()) throw new Error('promptDir must be directory');
  } catch (e) { fail('ROUTING_MANIFEST_INVALID', 'invalid manifest path: ' + e.message); }
  return { manifest: m, paths };
}
function checkPromptRef(promptDir, name) { if (!plainFile(name)) return 'unsafe prompt filename'; const abs = path.resolve(promptDir, name); if (path.dirname(abs) !== path.resolve(promptDir)) return 'prompt escapes directory'; if (!regularFile(abs)) return 'missing regular prompt file: ' + name; return null; }
function checkProfile(profile) { return typeof profile === 'string' && PROFILES.has(profile) ? null : 'unknown profile'; }
function validateManual(table, promptDir) {
  const issues = [];
  if (!isPlainObject(table)) fail('MANUAL_ROUTING_TABLE_INVALID', 'manual table must be object');
  if (table.schema !== 1) issues.push('schema must be 1');
  if (table.name !== 'dsh-compaction-engine-040/summary-manual-routing-table') issues.push('unexpected manual table name');
  if (table.priority !== 1) issues.push('priority must be 1');
  if (!Array.isArray(table.entries)) fail('MANUAL_ROUTING_TABLE_INVALID', 'manual entries must be array', [...issues, 'entries missing']);
  const seen = new Set();
  for (const [i,e] of table.entries.entries()) {
    const at = 'entries[' + i + ']';
    if (!isPlainObject(e)) { issues.push(at + ' must be object'); continue; }
    if (typeof e.supplierRoute !== 'string' || !e.supplierRoute || e.supplierRoute.trim() !== e.supplierRoute) issues.push(at + '.supplierRoute invalid');
    if (typeof e.requestModelId !== 'string' || !e.requestModelId || e.requestModelId.trim() !== e.requestModelId) issues.push(at + '.requestModelId invalid');
    if (typeof e.enabled !== 'boolean') issues.push(at + '.enabled must be boolean');
    const pr = checkPromptRef(promptDir, e.prompt); if (pr) issues.push(at + '.prompt ' + pr);
    const pf = checkProfile(e.profile); if (pf) issues.push(at + '.profile ' + pf);
    const sentinel = e.supplierRoute === RESERVED_PROVIDER || e.requestModelId === RESERVED_MODEL;
    if (e.enabled === true && e.example === true && !(e.supplierRoute === RESERVED_PROVIDER && e.requestModelId === RESERVED_MODEL)) issues.push(at + ': enabled example must keep reserved sentinels');
    if (sentinel && e.example !== true) issues.push(at + ': reserved sentinel requires example:true');
    if (e.enabled === true && typeof e.supplierRoute === 'string' && typeof e.requestModelId === 'string') {
      const key = JSON.stringify([e.supplierRoute, e.requestModelId]); if (seen.has(key)) issues.push('duplicate enabled composite key: ' + key); seen.add(key);
    }
  }
  if (issues.length) fail('MANUAL_ROUTING_TABLE_INVALID', 'invalid manual routing table', issues);
  return table;
}
function validateStandard(table, promptDir) {
  const issues = [];
  if (!isPlainObject(table)) fail('STANDARD_ROUTING_TABLE_INVALID', 'standard table must be object');
  if (table.schema !== 1) issues.push('schema must be 1');
  if (table.name !== 'dsh-compaction-engine-040/summary-routing-table') issues.push('unexpected standard table name');
  if (typeof table.version !== 'string' || !table.version) issues.push('version missing');
  if (!Array.isArray(table.rows) || table.rows.length === 0) fail('STANDARD_ROUTING_TABLE_INVALID', 'standard rows must be non-empty array', issues);
  const seen = new Set();
  for (const [i,row] of table.rows.entries()) {
    const at = 'rows[' + i + ']';
    if (!isPlainObject(row)) { issues.push(at + ' must be object'); continue; }
    if (typeof row.model !== 'string' || !row.model || row.payloadRouteKey !== row.model) issues.push(at + ' needs model == payloadRouteKey');
    if (typeof row.routeKeyMode !== 'string' || !row.routeKeyMode) issues.push(at + ' routeKeyMode missing');
    if (typeof row.payloadRouteKey === 'string') { if (seen.has(row.payloadRouteKey)) issues.push(at + ' duplicate route key ' + row.payloadRouteKey); seen.add(row.payloadRouteKey); }
    const pr = checkPromptRef(promptDir, row.prompt); if (pr) issues.push(at + '.prompt ' + pr);
    const pf = checkProfile(row.profile); if (pf) issues.push(at + '.profile ' + pf);
  }
  if (issues.length) fail('STANDARD_ROUTING_TABLE_INVALID', 'invalid standard routing table', issues);
  return table;
}
function loadPrompt(promptDir, file, profile, maxPromptBytes) {
  const abs = path.resolve(promptDir, file);
  if (path.dirname(abs) !== path.resolve(promptDir) || !regularFile(abs)) fail('SUMMARY_PROMPT_UNREADABLE', 'prompt is not a regular file in promptDir: ' + file);
  const { text, bytes, sha256: hash } = readUtf8(abs, 'SUMMARY_PROMPT_UNREADABLE', maxPromptBytes);
  if (!text.trim()) fail('SUMMARY_PROMPT_UNREADABLE', 'prompt is empty: ' + file);
  if (text.includes('\u0000')) fail('SUMMARY_PROMPT_UNREADABLE', 'prompt contains NUL: ' + file);
  return { text, bytes, sha256: hash };
}
/** Resolve the routing root. Explicit config/env must exist and be a directory; absent default home falls back to bundled defaults. */
export function resolveRoutingRoot({ configuredDir, env = process.env, bundledRoot = BUNDLED_ROUTING_ROOT } = {}) {
  const explicit = typeof configuredDir === 'string' && configuredDir.trim() !== '' ? configuredDir.trim() : (typeof env.DSH_COMPACTION_ROUTING_DIR === 'string' && env.DSH_COMPACTION_ROUTING_DIR.trim() !== '' ? env.DSH_COMPACTION_ROUTING_DIR.trim() : null);
  if (explicit !== null) {
    const abs = path.isAbsolute(explicit) ? explicit : path.resolve(typeof env.DSH_HOME === 'string' && env.DSH_HOME ? env.DSH_HOME : process.cwd(), explicit);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) fail('ROUTING_ROOT_NOT_FOUND', 'configured routing directory not found: ' + abs);
    return abs;
  }
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (home) { const candidate = path.join(home, 'compaction'); if (fs.existsSync(candidate)) { if (!fs.statSync(candidate).isDirectory()) fail('ROUTING_ROOT_INVALID', 'default routing root is not directory: ' + candidate); return candidate; } }
  if (!fs.existsSync(bundledRoot) || !fs.statSync(bundledRoot).isDirectory()) fail('ROUTING_ROOT_NOT_FOUND', 'bundled routing directory missing');
  return bundledRoot;
}
/**
 * Route one PTC summarization using fresh file reads only. The caller must already have resolved
 * the actual summary writer (provider/raw model) and looked up its effective display name.
 */
export function routeSummaryPrompt({ root, target, displayName = null, lookupError = null, maxPromptBytes = 65536 } = {}) {
  if (lookupError) fail('SUMMARY_MODEL_LOOKUP_FAILED', 'display-name lookup failed: ' + String(lookupError.message ?? lookupError));
  if (!isPlainObject(target) || typeof target.provider !== 'string' || !target.provider || typeof target.model !== 'string' || !target.model) fail('SUMMARY_TARGET_INVALID', 'summary target must have non-empty provider and model');
  const { manifest, paths } = readManifest(root);
  const manual = validateManual(readJson(paths.manualTable, 'MANUAL_ROUTING_TABLE_UNREADABLE'), paths.promptDir);
  const hasDisplay = typeof displayName === 'string' && displayName.trim() !== '';
  const key = hasDisplay ? displayName : target.model;
  if (target.provider === RESERVED_PROVIDER || key === RESERVED_MODEL || target.model === RESERVED_MODEL) fail('MANUAL_ROUTING_RESERVED_VALUE', 'reserved example sentinel cannot be used by a real request');
  const hit = manual.entries.find(e => e.enabled === true && e.supplierRoute === target.provider && e.requestModelId === key);
  if (hit) {
    const file = 'promptDir' in paths ? paths.promptDir : root;
    const promptPath = path.resolve(file, hit.prompt);
    const prompt = loadPrompt(file, hit.prompt, hit.profile, maxPromptBytes);
    return Object.freeze({ stage:'manual', matchedBy: hasDisplay ? 'display-name' : 'request-model-id-when-display-unset', target:{provider:target.provider,model:target.model}, displayName: hasDisplay ? displayName : null, routeKey:null, promptFile:hit.prompt, promptPath, promptSha256:prompt.sha256, promptBytes:prompt.bytes, template:prompt.text, profile:hit.profile, manifestVersion:manifest.version, tableVersion:manual.version, root, freshRead:true });
  }
  const lexicon = readJson(paths.lexicon, 'ROUTING_LEXICON_UNREADABLE');
  const standard = validateStandard(readJson(paths.standardTable, 'STANDARD_ROUTING_TABLE_UNREADABLE'), paths.promptDir);
  const formattingInput = hasDisplay ? displayName : target.model;
  let id = canonicalizeModelIdentity({ wireId: formattingInput, displayName: hasDisplay ? displayName : null, lexicon });
  let mode = id.mode;
  let payloadRouteKey = id.payloadRouteKey;
  let routeKey = id.routeKey;
  let unroutedReason = null;
  if (hasDisplay && mode === 'fallback-raw') { unroutedReason = 'display-name-unrecognized-no-raw-fallback'; payloadRouteKey = null; routeKey = null; mode = 'display-name-unrecognized'; }
  if (!unroutedReason) {
    const row = standard.rows.find(r => r.payloadRouteKey === payloadRouteKey);
    if (!row) unroutedReason = mode === 'fallback-raw' ? 'standard-raw-fallback-not-explicit' : 'standard-no-row';
    else if (mode === 'fallback-raw' && row.routeKeyMode !== 'fallback-raw') unroutedReason = 'standard-raw-fallback-not-explicit';
    else {
      const prompt = loadPrompt(paths.promptDir, row.prompt, row.profile, maxPromptBytes);
      return Object.freeze({ stage:'standard', target:{provider:target.provider,model:target.model}, displayName: hasDisplay ? displayName : null, routeKey, payloadRouteKey, identityMode:mode, promptFile:row.prompt, promptPath:path.resolve(paths.promptDir,row.prompt), promptSha256:prompt.sha256, promptBytes:prompt.bytes, template:prompt.text, profile:row.profile, manifestVersion:manifest.version, tableVersion:standard.version, root, freshRead:true });
    }
  }
  // Author decision: an unrecognized or unlisted model must not receive an empty/generic instruction.
  // Unlike the injection plugin's optional routing, compaction always has a usable default: the in-service DeepSeek prompt.
  const defaultPromptFile = 'deepseek-ptc-v3.md';
  const fallback = loadPrompt(paths.promptDir, defaultPromptFile, 'ptc-v3', maxPromptBytes);
  return Object.freeze({ stage:'default-deepseek', target:{provider:target.provider,model:target.model}, displayName: hasDisplay ? displayName : null, routeKey, payloadRouteKey, identityMode:mode, promptFile:defaultPromptFile, promptPath:path.resolve(paths.promptDir,defaultPromptFile), promptSha256:fallback.sha256, promptBytes:fallback.bytes, template:fallback.text, profile:'ptc-v3', unroutedReason, manifestVersion:manifest.version, tableVersion:standard.version, root, freshRead:true });
}
