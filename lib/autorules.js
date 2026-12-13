/**
 * csesh — Claude Code session manager
 * Copyright (c) 2025-2026 Arthur Pacaud (@ArthurPcd)
 * Licensed under Apache-2.0
 * https://github.com/ArthurPcd/csesh
 */

/**
 * Auto-done rules — mark recurring, non-interactive sessions (cron jobs,
 * scripted `claude -p` runs) as Done without touching their stored status.
 *
 *   auto-rules.json   { version: 1, rules: [rule, ...] }   (hand-editable, or via dashboard / `csesh rules`)
 *
 * rule = {
 *   id, name, enabled,
 *   mode: 'prefix' | 'contains' | 'exact' | 'regex' | 'any',   how `text` matches the prompt
 *   text,                                                       (case-insensitive; unused for 'any')
 *   on?: 'last',  match the last prompt you typed instead of the first — e.g. a closing "Done!".
 *                 Such a session reopens by itself when you write to it again.
 *   host?,      only sessions from this machine (name as shown in csesh)
 *   project?,   only sessions whose project short name or path equals this
 *   scriptedOnly  only non-interactive sessions (started with `claude -p` / the SDK)
 * }
 *
 * A matching session gets `autoRule` / `autoRuleId`; its effective status
 * becomes Done unless you set a status yourself (see lib/status.js). Nothing
 * is written to metadata.json, so editing or disabling a rule is instant and
 * fully reversible.
 */

import { readFile, writeFile, mkdir } from 'fs/promises';
import { join, dirname } from 'path';
import { TOOL_DIR } from './utils.js';

export const RULES_FILE = join(TOOL_DIR, 'auto-rules.json');
export const RULE_MODES = ['prefix', 'contains', 'exact', 'regex', 'any'];
export const RULE_ON = ['first', 'last'];

/** Shipped defaults: one generic catch-all, off. Personal rules live in the user's file. */
export const DEFAULT_RULES = [
  {
    id: 'all-scripted',
    name: 'Any non-interactive session (claude -p / SDK)',
    enabled: false,
    mode: 'any',
    text: '',
    scriptedOnly: true,
  },
];

const MAX_TEXT = 300;
const MAX_FIELD = 120;

// ── Validation / normalization (pure) ────────────────────────────────

function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'rule';
}

/**
 * Validate one rule. Returns { ok: true, rule } (normalized) or { ok: false, error }.
 */
export function normalizeRule(input) {
  if (!input || typeof input !== 'object') return { ok: false, error: 'rule must be an object' };
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80) return { ok: false, error: 'name is required (max 80 chars)' };
  const mode = input.mode || 'prefix';
  if (!RULE_MODES.includes(mode)) return { ok: false, error: `mode must be one of: ${RULE_MODES.join(', ')}` };
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (mode !== 'any' && !text) return { ok: false, error: `"${name}": text is required for mode ${mode}` };
  if (text.length > MAX_TEXT) return { ok: false, error: `"${name}": text is too long (max ${MAX_TEXT})` };
  if (mode === 'regex') {
    try { new RegExp(text, 'i'); } catch (e) { return { ok: false, error: `"${name}": invalid regex: ${e.message}` }; }
  }
  const on = input.on ?? 'first';
  if (!RULE_ON.includes(on)) return { ok: false, error: `"${name}": on must be one of: ${RULE_ON.join(', ')}` };
  if (on === 'last' && mode === 'any') return { ok: false, error: `"${name}": a last-prompt rule needs text to match (mode "any" ignores the prompt)` };
  const opt = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_FIELD) : undefined);
  const rule = {
    id: typeof input.id === 'string' && /^[a-z0-9-]{1,40}$/.test(input.id) ? input.id : slugify(name),
    name,
    enabled: input.enabled !== false,
    mode,
    text: mode === 'any' ? '' : text,
    scriptedOnly: input.scriptedOnly !== false,
  };
  if (on === 'last') rule.on = 'last';
  if (opt(input.host)) rule.host = opt(input.host);
  if (opt(input.project)) rule.project = opt(input.project);
  // A rule that would match every session is almost certainly a mistake
  if (mode === 'any' && !rule.scriptedOnly && !rule.host && !rule.project) {
    return { ok: false, error: `"${name}": mode "any" needs a machine, a project or "scripted only" — otherwise it marks every session Done` };
  }
  return { ok: true, rule };
}

/** Validate a whole list; makes ids unique. Returns { ok, rules } or { ok: false, error }. */
export function normalizeRules(list) {
  if (!Array.isArray(list)) return { ok: false, error: 'rules must be an array' };
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const res = normalizeRule(r);
    if (!res.ok) return res;
    let id = res.rule.id, n = 2;
    while (seen.has(id)) id = `${res.rule.id.slice(0, 36)}-${n++}`;
    seen.add(id);
    out.push({ ...res.rule, id });
  }
  return { ok: true, rules: out };
}

// ── Matching (pure) ──────────────────────────────────────────────────

const lc = s => String(s || '').toLowerCase();

/** The text a rule's prompt matcher looks at: the first prompt, or the last one for `on: 'last'` rules. */
export function sessionPrompt(s, on = 'first') {
  if (on === 'last') return s.lastPrompt || '';
  return s.firstPrompt || s.promptTitle || s.title || '';
}

/** Build a predicate for one (normalized) rule. */
export function compileRule(rule) {
  const text = lc(rule.text);
  const re = rule.mode === 'regex' ? new RegExp(rule.text, 'i') : null;
  const host = rule.host ? lc(rule.host) : null;
  const project = rule.project ? lc(rule.project) : null;
  return s => {
    if (rule.scriptedOnly && !s.nonInteractive) return false;
    if (host && lc(s.host) !== host) return false;
    if (project && lc(s.shortProject) !== project && lc(s.project) !== project && lc(s.cwd) !== project) return false;
    const p = sessionPrompt(s, rule.on);
    switch (rule.mode) {
      case 'any': return true;
      case 'prefix': return lc(p).startsWith(text);
      case 'contains': return lc(p).includes(text);
      case 'exact': return lc(p).trim() === text;
      case 'regex': return re.test(p);
      default: return false;
    }
  };
}

/**
 * Tag sessions matched by the first enabled rule (in list order) with
 * autoRule / autoRuleId (null when none). Mutates, returns sessions.
 */
export function tagAutoRules(sessions, rules) {
  const compiled = rules.filter(r => r.enabled).map(r => ({ r, test: compileRule(r) }));
  for (const s of sessions) {
    const hit = compiled.find(c => c.test(s));
    s.autoRule = hit ? hit.r.name : null;
    s.autoRuleId = hit ? hit.r.id : null;
  }
  return sessions;
}

/**
 * Preview: for each rule (enabled or not), the sessions it would match among
 * those active in the last `days` days.
 */
export function previewRules(sessions, rules, { days = 14, sample = 8, now = Date.now() } = {}) {
  const since = now - days * 86_400_000;
  const recent = sessions.filter(s => s.lastTimestamp && new Date(s.lastTimestamp).getTime() >= since);
  return rules.map(r => {
    const test = compileRule(r);
    const hits = recent.filter(test).sort((a, b) => String(b.lastTimestamp).localeCompare(String(a.lastTimestamp)));
    return {
      id: r.id,
      count: hits.length,
      explicit: hits.filter(s => s.statusExplicit && s.status !== 'done').length,
      sample: hits.slice(0, sample).map(s => ({
        id: s.id, host: s.host, project: s.shortProject, date: s.lastTimestamp,
        title: s.displayTitle || s.title, prompt: sessionPrompt(s, r.on).slice(0, 120),
      })),
    };
  });
}

// ── File I/O ─────────────────────────────────────────────────────────

/** Load rules; a missing or broken file falls back to the defaults (invalid rules are skipped). */
export async function loadRules() {
  let cfg;
  try { cfg = JSON.parse(await readFile(RULES_FILE, 'utf-8')); }
  catch { return DEFAULT_RULES.map(r => ({ ...r })); }
  const list = Array.isArray(cfg) ? cfg : (cfg?.rules || []);
  const good = list.map(normalizeRule).filter(r => r.ok).map(r => r.rule);
  return normalizeRules(good).rules;
}

export async function saveRules(list) {
  const res = normalizeRules(list);
  if (!res.ok) throw new Error(res.error);
  await mkdir(dirname(RULES_FILE), { recursive: true });
  await writeFile(RULES_FILE, JSON.stringify({ version: 1, rules: res.rules }, null, 2) + '\n', 'utf-8');
  return res.rules;
}

/** Load rules and tag sessions (used by mergeMetadata so API, CLI and dashboard agree). */
export async function applyAutoRules(sessions) {
  return tagAutoRules(sessions, await loadRules());
}
