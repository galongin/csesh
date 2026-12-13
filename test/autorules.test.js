/**
 * Auto-done rules (lib/autorules.js) and their place in the status precedence.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { normalizeRule, normalizeRules, compileRule, tagAutoRules, previewRules, DEFAULT_RULES } from '../lib/autorules.js';
import { applyStatus } from '../lib/status.js';
import { promptText } from '../lib/utils.js';
import { fastScan, fullScan, isTypedPrompt } from '../lib/scanner.js';
import { writeFileSync } from 'fs';

const cron = (over = {}) => ({
  id: 'c1', host: 'build-gw', shortProject: 'top', project: '/space/alice/top', nonInteractive: true,
  firstPrompt: 'Run the /nightly-lint-fix skill. This is the daily automated check.', title: 'Run the /nightly-lint-fix skill…',
  tier: 4, lastTimestamp: new Date().toISOString(), ...over,
});
const rule = over => normalizeRule({ name: 'lint cron', mode: 'prefix', text: 'Run the /nightly-lint-fix skill', host: 'build-gw', ...over }).rule;

describe('Auto-done rules — validation', () => {
  it('should ship only a disabled catch-all for scripted sessions', () => {
    assert.equal(DEFAULT_RULES.length, 1);
    assert.deepEqual([DEFAULT_RULES[0].mode, DEFAULT_RULES[0].enabled, DEFAULT_RULES[0].scriptedOnly], ['any', false, true]);
  });

  it('should reject bad rules', () => {
    assert.equal(normalizeRule({ name: '', mode: 'prefix', text: 'x' }).ok, false);
    assert.equal(normalizeRule({ name: 'a', mode: 'nope', text: 'x' }).ok, false);
    assert.equal(normalizeRule({ name: 'a', mode: 'prefix', text: '' }).ok, false);
    assert.match(normalizeRule({ name: 'a', mode: 'regex', text: '(' }).error, /invalid regex/);
  });

  it('should refuse a rule that would mark every session Done', () => {
    assert.match(normalizeRule({ name: 'all', mode: 'any', scriptedOnly: false }).error, /every session/);
    assert.equal(normalizeRule({ name: 'all on box', mode: 'any', scriptedOnly: false, host: 'build-gw' }).ok, true);
  });

  it('should default to enabled + scripted only, and make ids unique', () => {
    const r = normalizeRules([{ name: 'Say hi', mode: 'exact', text: 'say hi' }, { name: 'Say hi', mode: 'exact', text: 'hello' }]).rules;
    assert.deepEqual(r.map(x => x.id), ['say-hi', 'say-hi-2']);
    assert.equal(r[0].enabled, true);
    assert.equal(r[0].scriptedOnly, true);
  });
});

describe('Auto-done rules — matching', () => {
  it('should match by prompt prefix, case-insensitively', () => {
    assert.equal(compileRule(rule({ text: 'run THE /nightly-lint' }))(cron()), true);
    assert.equal(compileRule(rule({ text: 'Run the /other' }))(cron()), false);
  });

  it('should support contains / exact / regex / any', () => {
    assert.equal(compileRule(rule({ mode: 'contains', text: 'daily automated' }))(cron()), true);
    assert.equal(compileRule(rule({ mode: 'exact', text: 'say hi' }))(cron({ firstPrompt: 'Say hi ' })), true);
    assert.equal(compileRule(rule({ mode: 'exact', text: 'say hi' }))(cron({ firstPrompt: 'say hi there' })), false);
    assert.equal(compileRule(rule({ mode: 'regex', text: '^run the /\\w+-lint-fix' }))(cron()), true);
    assert.equal(compileRule(rule({ mode: 'any', text: '' }))(cron()), true);
  });

  it('should respect machine, project and scripted-only', () => {
    assert.equal(compileRule(rule())(cron({ host: 'other' })), false);
    assert.equal(compileRule(rule({ project: 'top' }))(cron()), true);
    assert.equal(compileRule(rule({ project: '/space/alice/top' }))(cron()), true);
    assert.equal(compileRule(rule({ project: 'else' }))(cron()), false);
    assert.equal(compileRule(rule())(cron({ nonInteractive: false })), false, 'interactive session typed the same prompt');
    assert.equal(compileRule(rule({ scriptedOnly: false }))(cron({ nonInteractive: false })), true);
  });

  it('should fall back to the prompt title when firstPrompt is missing (old cache)', () => {
    assert.equal(compileRule(rule())(cron({ firstPrompt: undefined, promptTitle: 'Run the /nightly-lint-fix skill. This…' })), true);
  });

  it('should ignore disabled rules and use the first enabled match', () => {
    const rules = normalizeRules([
      { name: 'off', mode: 'any', enabled: false },
      { name: 'first', mode: 'contains', text: 'lint' },
      { name: 'second', mode: 'any' },
    ]).rules;
    const [s] = tagAutoRules([cron()], rules);
    assert.deepEqual([s.autoRule, s.autoRuleId], ['first', 'first']);
    const [t] = tagAutoRules([cron({ nonInteractive: false })], rules);
    assert.equal(t.autoRule, null);
  });
});

describe('Auto-done rules — last prompt', () => {
  const DONE = '^(ok(ay)?[\\s,.!]*)?(all )?done[\\s.!]*$';
  const done = over => normalizeRule({ name: 'said done', mode: 'regex', text: DONE, on: 'last', scriptedOnly: false, ...over }).rule;
  const chat = over => cron({ nonInteractive: false, firstPrompt: 'find the old session', ...over });

  it('should keep "on" only for last-prompt rules and reject bad values', () => {
    assert.equal(done().on, 'last');
    assert.equal('on' in normalizeRule({ name: 'a', mode: 'exact', text: 'x', on: 'first' }).rule, false);
    assert.match(normalizeRule({ name: 'a', mode: 'exact', text: 'x', on: 'middle' }).error, /on must be/);
    assert.match(normalizeRule({ name: 'a', mode: 'any', on: 'last', host: 'build-gw' }).error, /needs text/);
  });

  it('should match a short closing "done", not a sentence that contains it', () => {
    const test = compileRule(done());
    for (const p of ['done', 'Done!', 'ok. done !', 'OK, all done']) assert.equal(test(chat({ lastPrompt: p })), true, p);
    for (const p of ['is the build done?', 'done with step 1, now do step 2', '']) assert.equal(test(chat({ lastPrompt: p })), false, p);
  });

  it('should look at the last prompt only, with no fallback to the title', () => {
    assert.equal(compileRule(done())(chat({ firstPrompt: 'done', title: 'done' })), false);
    assert.equal(compileRule(done({ on: 'first' }))(chat({ firstPrompt: 'done' })), true);
  });

  it('should reopen the session when you write to it again', () => {
    const rules = [done()];
    const status = over => applyStatus(tagAutoRules([chat(over)], rules))[0].status;
    assert.equal(status({ lastPrompt: 'Done!' }), 'done');
    assert.equal(status({ lastPrompt: 'one more thing' }), 'backlog');
    assert.equal(status({ lastPrompt: 'Done!', storedStatus: 'wip' }), 'wip');
  });
});

describe('Scanner — last typed prompt', () => {
  const user = (content, extra = {}) => ({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content }, ...extra });
  const assistant = text => ({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const scanBoth = async records => {
    const dir = mkdtempSync(join(tmpdir(), 'csesh-scan-'));
    try {
      const filePath = join(dir, 'abc.jsonl');
      writeFileSync(filePath, records.map(r => JSON.stringify(r)).join('\n') + '\n');
      const f = { id: 'abc', filePath, projectSlug: '-tmp-x' };
      return [(await fastScan(f)).lastPrompt, (await fullScan(f)).lastPrompt];
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  it('should tell typed prompts from the records Claude Code writes', () => {
    assert.equal(isTypedPrompt(user('Done!')), true);
    assert.equal(isTypedPrompt(user([{ type: 'text', text: 'look at this' }, { type: 'image', source: {} }])), true);
    assert.equal(isTypedPrompt(user('<command-message>comments</command-message>\n<command-name>/comments</command-name>')), true, 'a skill you invoked');
    assert.equal(isTypedPrompt(user([{ type: 'tool_result', tool_use_id: 't1', content: 'done' }])), false);
    assert.equal(isTypedPrompt(user('Done!', { isMeta: true })), false);
    assert.equal(isTypedPrompt(user('Done!', { isSidechain: true })), false);
    assert.equal(isTypedPrompt(user('summary…', { isCompactSummary: true })), false);
    for (const t of ['<command-name>/exit</command-name>', '<local-command-stdout>Bye!</local-command-stdout>', '<task-notification>\n<task-id>1</task-id>',
      '<bash-input>ls</bash-input>', '<system-reminder>\nnote\n</system-reminder>']) assert.equal(isTypedPrompt(user(t)), false, t);
    assert.equal(isTypedPrompt(user([{ type: 'text', text: '[Request interrupted by user]' }])), false);
    assert.equal(isTypedPrompt(assistant('done')), false);
  });

  it('should skip /exit, tool results and notices after the closing prompt', async () => {
    const [fast, full] = await scanBoth([
      user('find the old session'), assistant('found it'),
      user('ok. done !'), assistant('Good.'),
      user([{ type: 'tool_result', tool_use_id: 't1', content: 'x' }]),
      user('<task-notification>\n<task-id>1</task-id>\n</task-notification>'),
      user('<command-name>/exit</command-name>\n<command-message>exit</command-message>'),
      user('<local-command-stdout>Bye!</local-command-stdout>'),
    ]);
    assert.deepEqual([fast, full], ['ok. done !', 'ok. done !']);
  });

  it('should find the closing prompt even when it is far from the end of the file (fast scan)', async () => {
    const filler = Array.from({ length: 40 }, (_, i) => assistant('step ' + i));
    const head = Array.from({ length: 40 }, (_, i) => (i % 2 ? assistant('a' + i) : user('question ' + i)));
    const [fast, full] = await scanBoth([...head, user('Done!'), ...filler]);
    assert.deepEqual([fast, full], ['Done!', 'Done!']);
  });

  it('should use the newest prompt, so a later message replaces the closing one', async () => {
    const [fast, full] = await scanBoth([user('first'), assistant('a'), user('Done!'), assistant('b'), user('actually, one more thing'), assistant('c')]);
    assert.deepEqual([fast, full], ['actually, one more thing', 'actually, one more thing']);
  });
});

describe('Auto-done rules — status precedence', () => {
  const rules = normalizeRules([{ name: 'lint cron', mode: 'prefix', text: 'Run the /nightly' }]).rules;
  const status = over => applyStatus(tagAutoRules([cron(over)], rules))[0];

  it('should make a matched session Done (auto)', () => {
    const s = status();
    assert.deepEqual([s.status, s.statusAuto, s.statusExplicit], ['done', true, false]);
  });

  it('should never override a status you set', () => {
    const s = status({ storedStatus: 'wip' });
    assert.deepEqual([s.status, s.statusAuto, s.statusExplicit], ['wip', false, true]);
  });

  it('should go back to the tier default when no rule matches', () => {
    const s = status({ firstPrompt: 'help me debug this' });
    assert.deepEqual([s.status, s.statusAuto], ['backlog', false]);
  });
});

describe('Auto-done rules — preview', () => {
  it('should count matches in the window and flag ones you set yourself', () => {
    const old = new Date(Date.now() - 30 * 864e5).toISOString();
    const sessions = [cron({ id: 'a' }), cron({ id: 'b', statusExplicit: true, status: 'wip' }), cron({ id: 'c', lastTimestamp: old })];
    const [p] = previewRules(sessions, [rule()], { days: 14 });
    assert.equal(p.count, 2);
    assert.equal(p.explicit, 1);
    assert.equal(p.sample.length, 2);
  });
});

describe('promptText', () => {
  it('should strip markup and collapse whitespace, keeping more than the first line', () => {
    assert.equal(promptText('<pasted_content id="1">\nline one\n\nline two\n</pasted_content id="1">'), 'line one line two');
  });
});

describe('Auto-done rules — file', () => {
  it('should load defaults when there is no file, then round-trip a save', () => {
    const home = mkdtempSync(join(tmpdir(), 'csesh-rules-'));
    try {
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
        const m = await import(${JSON.stringify(new URL('../lib/autorules.js', import.meta.url).href)});
        const fs = await import('fs');
        const before = await m.loadRules();
        const existed = fs.existsSync(m.RULES_FILE);
        await m.saveRules([...before, { name: 'say hi', mode: 'exact', text: 'say hi', host: 'build-gw' }]);
        let bad = null; try { await m.saveRules([{ name: 'x', mode: 'regex', text: '(' }]); } catch (e) { bad = e.message; }
        console.log(JSON.stringify({ before: before.map(r => r.id), existed, after: (await m.loadRules()).map(r => r.id), bad }));
      `], { env: { ...process.env, HOME: home }, cwd: home }).toString();
      const r = JSON.parse(out);
      assert.deepEqual(r.before, ['all-scripted']);
      assert.equal(r.existed, false, 'loading must not create the file');
      assert.deepEqual(r.after, ['all-scripted', 'say-hi']);
      assert.match(r.bad, /invalid regex/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
