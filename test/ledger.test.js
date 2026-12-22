import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  BRIEF_LIMITS,
  DEFAULT_READ_LIMIT,
  HandoffLedger,
  MAX_BRIEF_CHARS,
  MAX_CHECKS,
  MAX_READ_CHARS,
  MAX_READ_LIMIT,
  MAX_REFS,
  MAX_TEXT_CHARS,
  buildAnchors,
  formatBrief,
  formatRead,
  ledgerPath,
  listWorkspaceLedgers,
  normalizeEntry,
  parseRef,
  parseLedger,
  sessionKey,
  supersededMap,
  verifyEntries,
} from '../src/ledger.js';

function workspace() {
  return mkdtempSync(join(tmpdir(), 'handoff-ledger-'));
}

function ledger(ws, session = 'session-alpha', clock = () => new Date('2026-12-22T02:00:00.000Z')) {
  return new HandoffLedger({ workspace: ws, session, now: clock });
}

test('append creates a durable Markdown ledger and returns accurate line numbers', () => {
  const ws = workspace();
  const store = ledger(ws);
  assert.equal(store.exists(), false);
  const first = store.append({ kind: 'goal', text: 'Ship the handoff plugin' });
  const second = store.append({
    kind: 'artifact',
    text: 'Draft is on disk',
    refs: ['D:\\workspace\\shared\\dsh-handoff-ledger\\index.js:10'],
  });
  assert.equal(first.duplicate, false);
  assert.equal(first.entry.id, 'E0001');
  assert.equal(store.exists(), true);
  const lines = readFileSync(store.path, 'utf8').split('\n');
  // Markdown line numbers are 1-based. The first entry begins at line 5;
  // after 4 header/entry lines it begins at line 9.
  assert.equal(lines[first.line - 1], `### E0001 | 2026-12-22T02:00:00.000Z | goal`);
  assert.equal(lines[second.line - 1], `### E0002 | 2026-12-22T02:00:00.000Z | artifact`);
  assert.equal(first.line, 5);
  assert.equal(second.line, 10);
  assert.equal(lines[first.line + 3], '');
  const parsed = parseLedger(readFileSync(store.path, 'utf8'));
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[1].refs, ['D:\\workspace\\shared\\dsh-handoff-ledger\\index.js:10']);
  assert.equal(parsed[0].refs.length, 0);
});

test('append deduplicates exact entries and assigns increasing sequence numbers', () => {
  const ws = workspace();
  let tick = 0;
  const store = ledger(ws, 's', () => new Date(2026, 11, 22, 0, 0, tick++));
  const a = store.append({ kind: 'decision', text: 'Line one\nLine two', refs: ['a.md:1'] });
  const dup = store.append({ kind: 'decision', text: 'Line one\r\nLine two\r\n', refs: ['a.md:1'] });
  assert.equal(a.duplicate, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.entry.id, 'E0001');
  assert.equal(dup.line, a.line);
  // Different kind or added ref is a new entry, not a duplicate.
  assert.equal(store.append({ kind: 'open', text: 'Line one\nLine two', refs: ['a.md:1'] }).duplicate, false);
  assert.equal(store.append({ kind: 'open', text: 'Line one\nLine two', refs: ['a.md:1', 'b.md:2'] }).duplicate, false);
  assert.deepEqual(store.load().map((e) => e.seq), [1, 2, 3]);
  assert.equal(store.load()[2].refs.length, 2);
});

test('revising a fact appends a newer entry without deleting history', () => {
  const ws = workspace();
  const store = ledger(ws);
  store.append({ kind: 'decision', text: 'Use option A because it is simpler' });
  store.append({ kind: 'decision', text: 'Use option B because A failed benchmark' });
  assert.equal(store.load().length, 2);
  assert.match(store.load()[1].text, /option B/);
});

test('normalizes and validates input limits', () => {
  assert.deepEqual(normalizeEntry({ kind: 'next', text: '  run tests \r\n now \r ' }), {
    kind: 'next', text: 'run tests \n now', refs: [],
  });
  assert.throws(() => normalizeEntry({ kind: 'unknown', text: 'x' }), /kind must be one of/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: ' \n ' }), /must not be empty/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x'.repeat(MAX_TEXT_CHARS + 1) }), /at most 1200/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', refs: Array(MAX_REFS + 1).fill('a:1') }), /at most 6 locators/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', refs: ['line\nbreak'] }), /single-line/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', refs: [12] }), /each refs item must be a string/);
  assert.equal(normalizeEntry({ kind: 'goal', text: 'x', refs: ['a:1', 'a:1', 'b:2'] }).refs.length, 2);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', refs: Array.from({ length: MAX_REFS }, (_, i) => `${i}${'r'.repeat(299)}`) }), /combined length/);
});

test('session IDs map to a path-safe, deterministic directory', () => {
  assert.equal(sessionKey('session-ab-12_x.'), 'session-ab-12_x.');
  assert.notEqual(sessionKey('..'), '..');
  assert.equal(sessionKey('a/b\\c'), sessionKey('a/b\\c'));
  assert.match(sessionKey('a/b\\c'), /^session-[0-9a-f]{24}$/);
  assert.match(sessionKey('雪'), /^session-[0-9a-f]{24}$/);
  assert.throws(() => sessionKey(''), /required/);
  assert.throws(() => sessionKey('a\nb'), /single-line/);
  const ws = workspace();
  const store = ledger(ws, 'a/b\\c');
  assert.ok(store.path.startsWith(join(ws, '.dsh', 'handoff')));
  assert.ok(!store.path.includes('..'));
  assert.equal(ledgerPath(ws, 'a/b\\c'), store.path);
});

test('read defaults to bounded newest window and supports kind and cursors', () => {
  const ws = workspace();
  let n = 0;
  const store = ledger(ws, 'session-alpha', () => new Date(2026, 11, 22, 2, 0, n++));
  for (let i = 1; i <= 14; i += 1) {
    store.append({ kind: i % 2 === 0 ? 'decision' : 'next', text: `Fact number ${i}` });
  }
  const latest = store.select();
  assert.equal(latest.candidates.length, DEFAULT_READ_LIMIT);
  assert.deepEqual(latest.candidates.map((e) => e.seq), [10, 11, 12, 13, 14]);
  const latestText = formatRead(latest);
  assert.match(latestText, /Total 14 entries; 14 match/);
  assert.match(latestText, /Showing E0010–E0014 \(5 of 5 in the requested window\)/);
  assert.match(latestText, /Older entries omitted \(9\); beforeSeq=10/);
  assert.match(latestText, /beforeSeq=10/);
  // Only the window appears; older facts are not reloaded into output.
  assert.doesNotMatch(latestText, /Fact number 9\b/);
  assert.match(latestText, /Fact number 14/);

  const older = formatRead(store.select({ beforeSeq: 10, limit: 3 }));
  assert.deepEqual(store.select({ beforeSeq: 10, limit: 3 }).candidates.map((e) => e.seq), [7, 8, 9]);
  assert.match(older, /Showing E0007–E0009/);
  assert.match(older, /Older entries omitted \(6\); beforeSeq=7/);
  assert.match(older, /beforeSeq=7/);
  assert.match(older, /afterSeq=9/);
  assert.doesNotMatch(older, /Fact number 6\b/);

  const forward = formatRead(store.select({ afterSeq: 9, limit: 3 }));
  assert.deepEqual(store.select({ afterSeq: 9, limit: 3 }).candidates.map((e) => e.seq), [10, 11, 12]);
  assert.match(forward, /Showing E0010–E0012/);
  assert.match(forward, /Newer entries omitted \(2\); afterSeq=12 continues forward/);
  assert.match(forward, /afterSeq=12/);
  assert.doesNotMatch(forward, /Fact number 13\b/);
  // Exact edges: earliest old page has no older entries but does have a
  // forward cursor back toward newer history.
  const earliest = formatRead(store.select({ beforeSeq: 5 }));
  assert.match(earliest, /Showing E0001–E0004/);
  assert.doesNotMatch(earliest, /Older entries omitted/);
  assert.match(earliest, /Newer entries omitted \(10\); afterSeq=4 continues forward/);
  assert.match(formatRead(store.select({ afterSeq: 14 })), /No matching handoff entries/);
  // A complete small ledger has nothing on either side.
  const complete = ledger(workspace(), 'small');
  complete.append({ kind: 'goal', text: 'only entry' });
  const completeText = formatRead(complete.select());
  assert.match(completeText, /No further entries in this direction\.$/);

  const decisionsAll = store.select({ kind: 'decision', limit: MAX_READ_LIMIT });
  assert.deepEqual(decisionsAll.candidates.map((e) => e.seq), [2, 4, 6, 8, 10, 12, 14]);
  assert.equal(decisionsAll.allCount, 14);
  assert.equal(decisionsAll.totalMatching, 7);
  assert.doesNotMatch(formatRead(decisionsAll), /Older entries omitted/);
  const decisionsWindow = formatRead(store.select({ kind: 'decision', limit: 5 }));
  assert.match(decisionsWindow, /Showing E0006–E0014/);
  assert.match(decisionsWindow, /Total 14 entries; 7 match the filter/);
  assert.match(decisionsWindow, /Older entries omitted \(2\); beforeSeq=6/);
  assert.doesNotMatch(decisionsWindow, /Fact number 2\b/);
  assert.throws(() => store.select({ kind: 'bad' }), /kind must be omitted/);
  assert.throws(() => store.select({ limit: 0 }), /limit must be an integer/);
  assert.throws(() => store.select({ limit: MAX_READ_LIMIT + 1 }), /limit must be an integer/);
  assert.throws(() => store.select({ limit: 1.5 }), /limit must be an integer/);
  assert.throws(() => store.select({ afterSeq: 1, beforeSeq: 3 }), /not both/);
  assert.throws(() => store.select({ afterSeq: -1 }), /non-negative integer/);
});

test('read output respects the character budget and reports a cursor', () => {
  const ws = workspace();
  const store = ledger(ws);
  for (let i = 1; i <= 6; i += 1) {
    store.append({
      kind: 'artifact',
      text: String(i).repeat(1100),
      refs: Array.from({ length: 4 }, (_, j) => `ref-${i}-${j}-${'x'.repeat(250)}`),
    });
  }
  const selection = store.select({ limit: MAX_READ_LIMIT });
  const rendered = formatRead(selection, { budgetChars: MAX_READ_CHARS });
  assert.ok(rendered.length <= MAX_READ_CHARS + 40, `rendered=${rendered.length}`);
  const shown = [...rendered.matchAll(/\[(E\d{4})\]/g)].map((m) => m[1]);
  assert.ok(shown.length >= 1 && shown.length < 6, `expected char budget to trim a 6-entry window, got ${shown}`);
  assert.equal(shown[shown.length - 1], 'E0006');
  assert.match(rendered, /Older entries omitted \(4\); beforeSeq=5/);
  assert.match(rendered, /\[E0005\]/);
  assert.equal(shown[0], 'E0005');
  assert.equal(shown[1], 'E0006');
});

test('parse fails loudly on corrupted files and preserves history until explicit edit', () => {
  const ws = workspace();
  const store = ledger(ws);
  store.append({ kind: 'decision', text: 'first' });
  const original = readFileSync(store.path, 'utf8');
  writeFileSync(store.path, original.replace('### E0001', '### BROKEN'), 'utf8');
  assert.throws(() => store.load(), /malformed/);
  writeFileSync(store.path, original + 'stray text\n', 'utf8');
  assert.throws(() => store.load(), /unexpected text outside an entry/);
  writeFileSync(store.path, original.replace('{"text":"first"}', '{oops}'), 'utf8');
  assert.throws(() => store.load(), /invalid JSON body/);
  writeFileSync(store.path, original, 'utf8');
  assert.equal(store.load().length, 1);
});

test('new-session discovery summarizes ledgers without dumping their contents', () => {
  const ws = workspace();
  assert.deepEqual(listWorkspaceLedgers(ws), []);
  ledger(ws, 'old').append({ kind: 'goal', text: 'Secret old goal text' });
  ledger(ws, 'current').append({ kind: 'next', text: 'Secret current next text' });
  writeFileSync(join(ws, '.dsh', 'handoff', 'junk.txt'), 'not a directory', 'utf8');
  mkdirSync(join(ws, '.dsh', 'handoff', 'empty-dir'), { recursive: true });
  const rows = listWorkspaceLedgers(ws);
  assert.deepEqual(rows.map((r) => r.session).sort(), ['current', 'old']);
  assert.ok(rows.every((r) => r.error === null && r.entries === 1));
  assert.ok(rows.every((r) => !JSON.stringify(r).includes('Secret')));
  assert.equal(rows[0].last.kind === 'next' || rows[0].last.kind === 'goal', true);
  assert.equal(existsSync(join(ws, '.dsh', 'handoff', 'empty-dir')), true);
});

test('timestamps use the injected clock and preserve chronological order', () => {
  const ws = workspace();
  let seq = 0;
  const store = ledger(ws, 'session-alpha', () => new Date(Date.UTC(2026, 11, 22, 2, 0, seq++)));
  const a = store.append({ kind: 'goal', text: 'a' });
  const b = store.append({ kind: 'next', text: 'b' });
  assert.equal(a.entry.at, '2026-12-22T02:00:00.000Z');
  assert.equal(b.entry.at, '2026-12-22T02:00:01.000Z');
  assert.equal(store.load()[0].at < store.load()[1].at, true);
});

test('normalizeEntry validates supersedes and checks', () => {
  const ok = normalizeEntry({
    kind: 'decision',
    text: 'Use supersedes',
    supersedes: ['E0001', ' E0001 ', 'E0002'],
    checks: [' test passes ', 'test passes', 'no drift'],
  });
  assert.deepEqual(ok.supersedes, ['E0001', 'E0002']);
  assert.deepEqual(ok.checks, ['test passes', 'no drift']);
  // The old two-field shape stays byte-compatible when new fields are omitted.
  assert.deepEqual(normalizeEntry({ kind: 'goal', text: 'plain' }), { kind: 'goal', text: 'plain', refs: [] });
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', supersedes: 'E0001' }), /supersedes must be an array/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', supersedes: ['E1'] }), /entry ID such as E0001/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', supersedes: [7] }), /each supersedes item must be a string/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', supersedes: ['E0001\nE0002'] }), /single-line/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', supersedes: Array.from({ length: 7 }, (_, i) => `E${String(i + 1).padStart(4, '0')}`) }), /at most 6/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', checks: Array(MAX_CHECKS + 1).fill('ok') }), /at most 6/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', checks: ['ok\nnext'] }), /single-line/);
  assert.throws(() => normalizeEntry({ kind: 'goal', text: 'x', checks: ['x'.repeat(301)] }), /at most 300/);
});

test('supersedes keeps old entries on disk and marks the newest chain', () => {
  const ws = workspace();
  const store = ledger(ws);
  const e1 = store.append({ kind: 'next', text: 'old next' });
  const e2 = store.append({ kind: 'next', text: 'newer next', supersedes: ['E0001'] });
  assert.equal(e2.entry.id, 'E0002');
  // Same text but a different supersedes list is a new entry.
  const e3 = store.append({ kind: 'next', text: 'newer next' });
  assert.equal(e3.entry.id, 'E0003');
  // The exact same entry (including supersedes and checks) deduplicates.
  const dup = store.append({ kind: 'next', text: 'newer next', supersedes: ['E0001'] });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.entry.id, 'E0002');
  assert.throws(() => store.append({ kind: 'next', text: 'bad', supersedes: ['E0099'] }), /unknown entry: E0099/);
  const all = store.load();
  assert.equal(all.length, 3);
  assert.deepEqual(all[0].supersedes, []);
  assert.deepEqual(all[1].supersedes, ['E0001']);
  const map = supersededMap(all);
  assert.equal(map.get(e1.entry.id), 'E0002');
  assert.equal(map.has('E0002'), false);
});

test('formatBrief drops superseded entries and caps per-kind newest entries', () => {
  const ws = workspace();
  let n = 0;
  const store = ledger(ws, 'brief', () => new Date(2026, 11, 22, 5, 0, n++));
  for (let i = 1; i <= 9; i += 1) store.append({ kind: 'decision', text: `decision number ${i}` });
  for (let i = 1; i <= 3; i += 1) store.append({ kind: 'next', text: `next number ${i}` });
  store.append({ kind: 'goal', text: 'Ship the improved ledger', checks: ['suite passes'] });
  const entries = store.load();
  const brief = formatBrief(entries, { path: store.path });
  assert.match(brief, /Total 13 entries; 13 active; 0 superseded/);
  assert.match(brief, /decision number 9/);
  assert.doesNotMatch(brief, /decision number 3\b/); // newest BRIEF_LIMITS.decision (6) kept
  assert.match(brief, /next number 3/);
  assert.match(brief, /checks: suite passes/);
  // Superseding removes the old entry from the brief while history remains.
  store.append({ kind: 'next', text: 'replacement next', supersedes: ['E0010'] });
  const entries2 = store.load();
  assert.equal(entries2.find((e) => e.id === 'E0010').text, 'next number 1');
  const brief2 = formatBrief(entries2, { path: store.path });
  assert.match(brief2, /14 entries; 13 active; 1 superseded/);
  assert.doesNotMatch(brief2, /next number 1\n/);
  assert.match(brief2, /replacement next/);
  // Chained replacement marks the middle entry as superseded too.
  store.append({ kind: 'next', text: 'latest next', supersedes: ['E0014'] });
  const brief3 = formatBrief(store.load(), { path: store.path });
  assert.doesNotMatch(brief3, /replacement next/);
  assert.match(brief3, /latest next/);
  // Budget is respected and omitted active entries are reported.
  const big = ledger(workspace(), 'big');
  for (let i = 1; i <= 8; i += 1) big.append({ kind: 'artifact', text: `${i}`.repeat(1000) });
  const limited = formatBrief(big.load(), { budgetChars: MAX_BRIEF_CHARS, path: big.path });
  assert.ok(limited.length <= MAX_BRIEF_CHARS, `len=${limited.length}`);
  assert.match(limited, /active entries omitted from the brief/);
  // Empty and filtered views behave predictably.
  assert.match(formatBrief([], { path: 'x.md' }), /No entries yet/);
  const onlyGoals = formatBrief(entries, { limits: { goal: BRIEF_LIMITS.goal }, path: store.path });
  assert.match(onlyGoals, /Ship the improved ledger/);
  assert.doesNotMatch(onlyGoals, /latest next/);
  // A kind whose every entry is superseded does not resurrect old entries.
  const dead = ledger(workspace(), 'dead');
  dead.append({ kind: 'open', text: 'obsolete question' });
  dead.append({ kind: 'open', text: 'resolved', supersedes: ['E0001'] });
  const deadBrief = formatBrief(dead.load(), { path: dead.path });
  assert.doesNotMatch(deadBrief, /obsolete question/);
});

test('parseLedger round-trips new fields and rejects malformed ones', () => {
  const ws = workspace();
  const store = ledger(ws);
  store.append({ kind: 'constraint', text: 'Never restart the host', checks: ['host PID unchanged'], refs: ['a.md:1'] });
  store.append({ kind: 'constraint', text: 'Host stays up', supersedes: ['E0001'] });
  const parsed = store.load();
  assert.deepEqual(parsed[0].checks, ['host PID unchanged']);
  assert.deepEqual(parsed[1].supersedes, ['E0001']);
  assert.deepEqual(parsed[0].anchors, []);
  const original = readFileSync(store.path, 'utf8');
  writeFileSync(store.path, original.replace('"supersedes":["E0001"]', '"supersedes":["bad-id"]'), 'utf8');
  assert.throws(() => store.load(), /invalid supersedes ID/);
  writeFileSync(store.path, original.replace('"checks":["host PID unchanged"]', '"checks":[5]'), 'utf8');
  assert.throws(() => store.load(), /invalid entry fields/);
  writeFileSync(store.path, original, 'utf8');
  assert.equal(store.load().length, 2);
});

test('parseRef resolves workspace paths and rejects escapes and URLs', () => {
  const ws = workspace();
  const abs = join(ws, 'docs', 'a.md');
  assert.deepEqual(parseRef(ws, 'docs/a.md:12-L14'), { file: abs, rel: 'docs/a.md', line: 12 });
  assert.deepEqual(parseRef(ws, 'docs\\a.md:3'), { file: abs, rel: 'docs/a.md', line: 3 });
  assert.deepEqual(parseRef(ws, `${abs}:9`), { file: abs, rel: 'docs/a.md', line: 9 });
  assert.deepEqual(parseRef(ws, 'docs/a.md#L7'), { file: abs, rel: 'docs/a.md', line: 7 });
  assert.equal(parseRef(ws, '../outside.md:1').file, null);
  assert.equal(parseRef(ws, 'C:\\other\\file.txt:1').file, null);
  assert.equal(parseRef(ws, 'https://example.com/x.md').file, null);
  assert.equal(parseRef(ws, '[seq 12-14]').file, null);
  assert.equal(parseRef(ws, 'plain-note').file, null);
  assert.equal(parseRef(ws, 'seq 3..5').file, null);
});

test('anchored refs verify fresh, changed, missing and unanchored without leaking contents', () => {
  const ws = workspace();
  mkdirSync(join(ws, 'docs'), { recursive: true });
  const docPath = join(ws, 'docs', 'spec.md');
  writeFileSync(docPath, 'line one\nline two\nsecret body text\n', 'utf8');
  const store = ledger(ws);
  store.append({ kind: 'artifact', text: 'Spec is at docs/spec.md', refs: ['docs/spec.md:2'] });
  store.append({ kind: 'goal', text: 'Keep going', refs: ['https://example.com/x', 'missing.md:1'] });
  let entries = store.load();
  assert.equal(entries[0].anchors.length, 1);
  assert.match(entries[0].anchors[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(entries[0].anchors[0].path, 'docs/spec.md');
  let results = verifyEntries(entries, ws, { scope: 'active' });
  assert.deepEqual(results[0].statuses, ['fresh']);
  // Missing at record time is unanchored; it is not re-read later.
  assert.deepEqual(results[1].statuses, ['unanchored']);
  writeFileSync(docPath, 'line one changed\nline two\n', 'utf8');
  results = verifyEntries(store.load(), ws, { scope: 'active' });
  assert.deepEqual(results[0].statuses, ['changed']);
  assert.ok(!JSON.stringify(results).includes('secret body text'));
  // The strict mode in the CLI-facing verifier reports the unanchored reason.
  store.append({ kind: 'next', text: 'Fresh replacement', supersedes: ['E0001'], refs: ['docs/spec.md:1'] });
  results = verifyEntries(store.load(), ws, { scope: 'active' });
  assert.equal(results.length, 2);
  // E0002 remains active (unanchored), E0003 is the active replacement and fresh.
  assert.deepEqual(results.map((r) => r.id), ['E0002', 'E0003']);
  assert.deepEqual(results[1].statuses, ['fresh']);
  const withAll = verifyEntries(store.load(), ws, { scope: 'all' });
  assert.equal(withAll.find((r) => r.id === 'E0001').statuses.includes('stale'), true);
  assert.equal(withAll.find((r) => r.id === 'E0001').supersededBy, 'E0003');
  // Deleting the file yields missing.
  unlinkSync(docPath);
  results = verifyEntries(store.load(), ws, { scope: 'active' });
  assert.deepEqual(results[1].statuses, ['missing']);
  // Re-writing different content flags the active replacement as changed.
  writeFileSync(docPath, 'different again\n', 'utf8');
  results = verifyEntries(store.load(), ws, { scope: 'active' });
  assert.deepEqual(results[1].statuses, ['changed']);
});
