import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, statSync, existsSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, inject, name } from '../index.js';
import { HANDOFF_PROMPT, PROMPT_SECTION } from '../src/tools.js';

function fakeHost(workspace) {
  const sections = [];
  const tools = new Map();
  const ctx = {
    systemPrompt: { section(spec) { sections.push(spec); return () => {}; } },
    tools: { register(spec) { assert.ok(!tools.has(spec.name)); tools.set(spec.name, spec); } },
    workingDirectory: { async ensure(agent, signal) { return workspace; } },
  };
  return { ctx, sections, tools };
}

test('plugin module exports the expected metadata and registers host-only pieces', async () => {
  assert.equal(name, 'dsh-handoff-ledger');
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'workingDirectory']);
  const ws = mkdtempSync(join(tmpdir(), 'handoff-index-'));
  const { ctx, sections, tools } = fakeHost(ws);
  await apply(ctx);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, PROMPT_SECTION);
  assert.equal(sections[0].text, HANDOFF_PROMPT);
  assert.equal(sections[0].order, 700);
  assert.equal(sections[0].interpolate, false);
  assert.deepEqual([...tools.keys()], ['handoff_append', 'handoff_read']);
  for (const tool of tools.values()) {
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(typeof tool.description, 'string');
    const block = tool.output.render({}, { report: 'x' });
    assert.deepEqual(block, [{ type: 'text', text: 'x' }]);
  }
  assert.deepEqual(tools.get('handoff_append').parameters.required, ['kind', 'text']);
  assert.equal(tools.get('handoff_read').parameters.required, undefined);
  // The registrar accepts only raw JSON schemas and this output contract.
  // Loading the module must not have created any workspace files yet.
  const children = readdirSync(ws);
  assert.deepEqual(children, []);
});

test('host tools append, deduplicate, and read back through exec contract', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'handoff-index-'));
  const { ctx, tools } = fakeHost(ws);
  await apply(ctx);
  const append = tools.get('handoff_append');
  const read = tools.get('handoff_read');
  const exec = { agent: { session: { id: 'session-through-host' } }, signal: new AbortController().signal };
  const r1 = await append.execute({ kind: 'goal', text: 'Keep a durable handoff', refs: ['notes.md:12'] }, exec);
  assert.match(r1.report, /^Recorded E0001 \(goal\) at .*HANDOFF\.md:5\.$/);
  const rDup = await append.execute({ kind: 'goal', text: 'Keep a durable handoff', refs: ['notes.md:12'] }, exec);
  assert.match(rDup.report, /^Already recorded E0001/);
  await append.execute({ kind: 'next', text: 'Verify isolated host load' }, exec);
  const latest = await read.execute({}, exec);
  assert.match(latest.report, /Total 2 entries/);
  assert.match(latest.report, /Showing E0001–E0002/);
  const onlyNext = await read.execute({ kind: 'next' }, exec);
  assert.match(onlyNext.report, /Total 2 entries; 1 match the filter/);
  assert.doesNotMatch(onlyNext.report, /Keep a durable handoff/);
  const none = await read.execute({ afterSeq: 99 }, exec);
  assert.match(none.report, /No matching handoff entries/);
  assert.match(none.report, /Total 2 entries/);
  assert.ok(existsSync(join(ws, '.dsh', 'handoff', 'session-through-host', 'HANDOFF.md')));
});

test('new session with no ledger lists summaries or reads the only readable ledger', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'handoff-index-'));
  const { ctx, tools } = fakeHost(ws);
  await apply(ctx);
  const read = tools.get('handoff_read');
  const append = tools.get('handoff_append');
  const execNew = { agent: { session: { id: 'session-new' } }, signal: new AbortController().signal };
  const empty = await read.execute({}, execNew);
  assert.match(empty.report, /No workspace handoff ledgers exist yet/);
  const execOld = { agent: { session: { id: 'session-old' } }, signal: new AbortController().signal };
  await append.execute({ kind: 'decision', text: 'Private old decision content' }, execOld);
  const single = await read.execute({}, execNew);
  assert.match(single.report, /reading the only workspace ledger \(session-old\)/);
  assert.match(single.report, /Private old decision content/);
  // A second session ledger makes ownership ambiguous: list metadata only,
  // do not silently pull unrelated session state into this conversation.
  const execOther = { agent: { session: { id: 'session-other' } }, signal: new AbortController().signal };
  await append.execute({ kind: 'open', text: 'Unrelated private other content' }, execOther);
  const ambiguous = await read.execute({}, execNew);
  assert.match(ambiguous.report, /Available workspace ledgers/);
  assert.match(ambiguous.report, /session-old: 1 entries/);
  assert.match(ambiguous.report, /session-other: 1 entries/);
  assert.doesNotMatch(ambiguous.report, /Private old decision content|Unrelated private other content/);
  const explicit = await read.execute({ session: 'session-other' }, execNew);
  assert.match(explicit.report, /Unrelated private other content/);
  await assert.rejects(() => append.execute({ kind: 'goal', text: 'x', refs: [12] }, execNew), (error) => {
    return /each refs item must be a string/.test(error.message);
  });
});

test('handoff_read brief/verify views work through the host tools', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'handoff-index-'));
  mkdirSync(join(ws, 'docs'), { recursive: true });
  const doc = join(ws, 'docs', 'plan.md');
  writeFileSync(doc, 'first line\nsecond line\n', 'utf8');
  const { ctx, tools } = fakeHost(ws);
  await apply(ctx);
  const append = tools.get('handoff_append');
  const read = tools.get('handoff_read');
  const exec = { agent: { session: { id: 'session-views' } }, signal: new AbortController().signal };
  const r1 = await append.execute({ kind: 'next', text: 'Old next step' }, exec);
  assert.match(r1.report, /^Recorded E0001 \(next\)/);
  const r2 = await append.execute({ kind: 'next', text: 'New next step', supersedes: ['E0001'], checks: ['suite green'], refs: ['docs/plan.md:2'] }, exec);
  assert.match(r2.report, /^Recorded E0002 \(next\).*supersedes E0001; checks recorded\./);
  await append.execute({ kind: 'constraint', text: 'Never restart production host', checks: ['host PID unchanged'] }, exec);
  const brief = await read.execute({ view: 'brief' }, exec);
  assert.match(brief.report, /Total 3 entries; 2 active; 1 superseded/);
  assert.match(brief.report, /New next step/);
  assert.match(brief.report, /checks: suite green/);
  assert.doesNotMatch(brief.report, /Old next step/);
  assert.match(brief.report, /Never restart production host/);
  const verify = await read.execute({ view: 'verify' }, exec);
  assert.match(verify.report, /Verified 2 entries \(scope active\); total 3, active 2/);
  assert.match(verify.report, /E0002 next: fresh/);
  writeFileSync(doc, 'changed content\n', 'utf8');
  const verifyChanged = await read.execute({ view: 'verify', kind: undefined }, exec);
  assert.match(verifyChanged.report, /E0002 next: changed/);
  assert.match(verifyChanged.report, /E0003 constraint: no refs/);
  const verifyAll = await read.execute({ view: 'verify', scope: 'all' }, exec);
  assert.match(verifyAll.report, /E0001 next: stale; replaced by E0002/);
  const invalid = await read.execute({ view: 'brief', limit: 2 }, exec).catch((e) => e);
  assert.ok(invalid instanceof Error);
  assert.match(invalid.message, /does not accept afterSeq\/beforeSeq\/limit/);
  const session = await append.execute({ kind: 'goal', text: 'Filtered goal' }, exec);
  const onlyGoal = await read.execute({ view: 'brief', kind: 'goal' }, exec);
  assert.match(onlyGoal.report, /Filtered goal/);
  assert.doesNotMatch(onlyGoal.report, /New next step/);
});
