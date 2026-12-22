/**
 * File-backed handoff ledger. No DSH imports here, so the storage contract can
 * be tested with plain Node. One Markdown file per (workspace, session).
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const HANDOFF_KINDS = Object.freeze([
  'goal',        // current objective
  'constraint',  // hard constraint
  'decision',    // settled decision + reason
  'artifact',    // durable product + locator
  'deadend',     // failed attempt + lesson
  'open',        // unresolved question
  'next',        // next concrete step
]);
export const MAX_TEXT_CHARS = 1200;
export const MAX_REFS = 6;
export const MAX_REF_CHARS = 300;
export const MAX_REFS_TOTAL_CHARS = 1200;
export const DEFAULT_READ_LIMIT = 5;
export const MAX_READ_LIMIT = 10;
export const MAX_READ_CHARS = 6000;
export const MAX_SUPERSEDES = 6;
export const MAX_CHECKS = 6;
export const MAX_CHECK_CHARS = 300;
export const MAX_CHECKS_TOTAL_CHARS = 1200;
export const MAX_BRIEF_CHARS = 4000;
export const MAX_ANCHOR_BYTES = 2 * 1024 * 1024;
export const ENTRY_ID = /^E\d{4,}$/;
export const BRIEF_KIND_ORDER = Object.freeze(['goal', 'constraint', 'open', 'next', 'decision', 'artifact', 'deadend']);
export const BRIEF_LIMITS = Object.freeze({ goal: 2, constraint: 6, open: 5, next: 5, decision: 6, artifact: 8, deadend: 3 });

const HANDOFF_DIR = '.dsh';
const LEDGER_DIR = 'handoff';
const LEDGER_FILE = 'HANDOFF.md';
const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEADER_LINE = /^### (E(\d{4,})) \| (\S+) \| ([a-z]+)\s*$/;

/** Normalize CRLF/CR to LF and trim surrounding blank space. */
function normalizeNewlines(value) {
  return value.replace(/\r\n?/g, '\n').trim();
}

export function isHandoffKind(kind) {
  return typeof kind === 'string' && HANDOFF_KINDS.includes(kind);
}

function normalizeStringList(raw, { field, max, maxChars, totalChars, pattern, patternHint }) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${field} must be an array of strings`);
  if (raw.length > max) {
    throw new Error(`${field} must contain at most ${max} items`);
  }
  const items = [];
  let total = 0;
  for (const value of raw) {
    if (typeof value !== 'string') throw new Error(`each ${field} item must be a string`);
    const item = value.trim();
    if (item.length === 0 || /[\r\n\u0000]/.test(item)) {
      throw new Error(`each ${field} item must be a non-empty single-line string`);
    }
    if (pattern && !pattern.test(item)) {
      throw new Error(`each ${field} item must be ${patternHint}`);
    }
    if (item.length > maxChars) {
      throw new Error(`each ${field} item must be at most ${maxChars} characters`);
    }
    if (items.includes(item)) continue;
    total += item.length;
    if (total > totalChars) {
      throw new Error(`${field} combined length must be at most ${totalChars} characters`);
    }
    items.push(item);
  }
  return items;
}

/** Entry IDs that newer entries replace, in append order. */
export function supersededMap(entries) {
  const map = new Map();
  for (const entry of entries) {
    for (const target of entry.supersedes ?? []) map.set(target, entry.id);
  }
  return map;
}

/**
 * Deterministic, path-safe directory name. Ordinary DSH session ids pass
 * through unchanged; an id with separators or other characters is hashed.
 */
export function sessionKey(raw) {
  if (typeof raw !== 'string') throw new Error('a session id must be a string');
  const value = raw.trim();
  if (value.length === 0 || value.length > 512 || /[\r\n\u0000]/.test(value)) {
    throw new Error('a non-empty single-line session id is required');
  }
  return SAFE_SESSION.test(value)
    ? value
    : `session-${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 24)}`;
}

export function handoffRoot(workspace) {
  if (typeof workspace !== 'string' || workspace.trim() === '') {
    throw new Error('a workspace directory is required');
  }
  return join(workspace, HANDOFF_DIR, LEDGER_DIR);
}

export function ledgerPath(workspace, session) {
  return join(handoffRoot(workspace), sessionKey(session), LEDGER_FILE);
}

/** Validate and canonicalize one appended entry. */
export function normalizeEntry(input) {
  const kind = input?.kind;
  if (!isHandoffKind(kind)) {
    throw new Error(`kind must be one of: ${HANDOFF_KINDS.join(', ')}`);
  }
  if (typeof input?.text !== 'string') throw new Error('text must be a string');
  const text = normalizeNewlines(input.text);
  if (text.length === 0) throw new Error('text must not be empty');
  if (text.length > MAX_TEXT_CHARS) {
    throw new Error(`text must be at most ${MAX_TEXT_CHARS} characters`);
  }
  const rawRefs = input?.refs ?? [];
  if (!Array.isArray(rawRefs)) throw new Error('refs must be an array of locator strings');
  if (rawRefs.length > MAX_REFS) {
    throw new Error(`refs must contain at most ${MAX_REFS} locators`);
  }
  const refs = [];
  let total = 0;
  for (const raw of rawRefs) {
    if (typeof raw !== 'string') throw new Error('each refs item must be a string');
    const ref = normalizeNewlines(raw);
    if (ref.length === 0 || /[\r\n\u0000]/.test(ref)) {
      throw new Error('each refs item must be a non-empty single-line path or locator');
    }
    if (ref.length > MAX_REF_CHARS) {
      throw new Error(`each refs item must be at most ${MAX_REF_CHARS} characters`);
    }
    if (refs.includes(ref)) continue;
    total += ref.length;
    if (total > MAX_REFS_TOTAL_CHARS) {
      throw new Error(`refs combined length must be at most ${MAX_REFS_TOTAL_CHARS} characters`);
    }
    refs.push(ref);
  }
  const supersedes = normalizeStringList(input?.supersedes, {
    field: 'supersedes',
    max: MAX_SUPERSEDES,
    maxChars: 32,
    totalChars: 256,
    pattern: ENTRY_ID,
    patternHint: 'an entry ID such as E0001',
  });
  const checks = normalizeStringList(input?.checks, {
    field: 'checks',
    max: MAX_CHECKS,
    maxChars: MAX_CHECK_CHARS,
    totalChars: MAX_CHECKS_TOTAL_CHARS,
  });
  const normalized = { kind, text, refs };
  if (supersedes.length > 0) normalized.supersedes = supersedes;
  if (checks.length > 0) normalized.checks = checks;
  return normalized;
}

function renderEntry(entry) {
  const body = { text: entry.text };
  if (entry.refs.length > 0) body.refs = entry.refs;
  if ((entry.supersedes ?? []).length > 0) body.supersedes = entry.supersedes;
  if ((entry.checks ?? []).length > 0) body.checks = entry.checks;
  if ((entry.anchors ?? []).length > 0) body.anchors = entry.anchors;
  return `### ${entry.id} | ${entry.at} | ${entry.kind}\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`\n\n`;
}

function headerFor(workspace, session) {
  return `# Handoff ledger\nSession: ${session}\nWorkspace: ${workspace}\n\n`;
}

/** Parse a ledger file; malformed content fails loudly instead of dropping rows. */
export function parseLedger(source, filePath = 'HANDOFF.md') {
  if (typeof source !== 'string') throw new Error('ledger source must be text');
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const entries = [];
  let preamble = true;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const header = HEADER_LINE.exec(line);
    if (header) {
      preamble = false;
      const [, id, digits, at, kind] = header;
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(at) || !isHandoffKind(kind)) {
        throw new Error(`handoff ledger is malformed at ${filePath}:${i + 1} (invalid entry header)`);
      }
      if (lines[i + 1] !== '```json' || lines[i + 3] !== '```') {
        throw new Error(`handoff ledger is malformed at ${filePath}:${i + 1} (entry body must be one JSON line in a json fence)`);
      }
      let body;
      try {
        body = JSON.parse(lines[i + 2]);
      } catch {
        throw new Error(`handoff ledger is malformed at ${filePath}:${i + 3} (invalid JSON body)`);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || typeof body.text !== 'string' || body.text.trim() === ''
        || (body.refs !== undefined && (!Array.isArray(body.refs) || body.refs.some((r) => typeof r !== 'string')))) {
        throw new Error(`handoff ledger is malformed at ${filePath}:${i + 3} (invalid entry fields)`);
      }
      for (const field of ['supersedes', 'checks']) {
        if (body[field] !== undefined
          && (!Array.isArray(body[field]) || body[field].some((v) => typeof v !== 'string' || v.trim() === '' || /[\r\n\u0000]/.test(v)))) {
          throw new Error(`handoff ledger is malformed at ${filePath}:${i + 3} (invalid entry fields)`);
        }
      }
      if ((body.supersedes ?? []).some((id) => !ENTRY_ID.test(id))) {
        throw new Error(`handoff ledger is malformed at ${filePath}:${i + 3} (invalid supersedes ID)`);
      }
      if (body.anchors !== undefined
        && (!Array.isArray(body.anchors) || body.anchors.some((a) => !a || typeof a !== 'object'
          || typeof a.ref !== 'string' || typeof a.path !== 'string'
          || typeof a.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.sha256)))) {
        throw new Error(`handoff ledger is malformed at ${filePath}:${i + 3} (invalid ref anchors)`);
      }
      entries.push({
        id,
        seq: Number(digits),
        at,
        kind,
        text: body.text,
        refs: body.refs ?? [],
        supersedes: body.supersedes ?? [],
        checks: body.checks ?? [],
        anchors: body.anchors ?? [],
        line: i + 1,
      });
      i += 3;
      continue;
    }
    if (line.trim() === '') continue;
    // Only the fixed file preamble may precede the first entry. Any other
    // heading or stray prose is corruption, not a marker to silently skip.
    if (preamble && (line === '# Handoff ledger' || /^(?:Session|Workspace): \S/.test(line))) continue;
    throw new Error(`handoff ledger is malformed at ${filePath}:${i + 1} (unexpected text outside an entry)`);
  }
  return entries;
}

/**
 * Read/append operations for one workspace + session ledger.
 * Appends are synchronous within one JavaScript process; do not treat this as
 * a cross-process lock for multiple writers editing the same ledger.
 */
export class HandoffLedger {
  constructor({ workspace, session, now = () => new Date() }) {
    this.workspace = workspace;
    this.session = sessionKey(session);
    this.path = ledgerPath(workspace, this.session);
    this.now = now;
  }

  exists() {
    return existsSync(this.path);
  }

  load() {
    if (!this.exists()) return [];
    const source = readFileSync(this.path, 'utf8');
    return parseLedger(source, this.path);
  }

  append(input) {
    const normalized = normalizeEntry(input);
    const existing = this.exists() ? readFileSync(this.path, 'utf8') : '';
    const entries = existing === '' ? [] : parseLedger(existing, this.path);
    const duplicate = entries.find((entry) => entry.kind === normalized.kind
      && entry.text === normalized.text
      && entry.refs.length === normalized.refs.length
      && entry.refs.every((ref, index) => ref === normalized.refs[index])
      && sameList(entry.supersedes, normalized.supersedes ?? [])
      && sameList(entry.checks, normalized.checks ?? []));
    if (duplicate) return { duplicate: true, entry: duplicate, path: this.path, line: duplicate.line };

    for (const target of normalized.supersedes ?? []) {
      if (!entries.some((entry) => entry.id === target)) {
        throw new Error(`supersedes targets an unknown entry: ${target}`);
      }
    }
    const seq = entries.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
    const entry = {
      id: `E${String(seq).padStart(4, '0')}`,
      seq,
      at: this.now().toISOString(),
      kind: normalized.kind,
      text: normalized.text,
      refs: normalized.refs,
      supersedes: normalized.supersedes ?? [],
      checks: normalized.checks ?? [],
      anchors: buildAnchors(this.workspace, normalized.refs),
    };
    const prefix = existing === ''
      ? headerFor(this.workspace, this.session)
      : (existing.endsWith('\n') ? '' : '\n');
    const startsAtLine = (existing + prefix).split('\n').length;
    const chunk = prefix + renderEntry(entry);
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, chunk, 'utf8');
    entry.line = startsAtLine;
    return { duplicate: false, entry, path: this.path, line: entry.line };
  }

  /** Filter and window entries before formatting; never returns whole history by default. */
  select({ kind, afterSeq, beforeSeq, limit } = {}) {
    if (kind !== undefined && !isHandoffKind(kind)) {
      throw new Error(`kind must be omitted or one of: ${HANDOFF_KINDS.join(', ')}`);
    }
    if (limit === undefined) limit = DEFAULT_READ_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) {
      throw new Error(`limit must be an integer from 1 to ${MAX_READ_LIMIT}`);
    }
    if (afterSeq !== undefined && beforeSeq !== undefined) {
      throw new Error('use afterSeq or beforeSeq, not both');
    }
    for (const [name, value] of [['afterSeq', afterSeq], ['beforeSeq', beforeSeq]]) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        throw new Error(`${name} must be a non-negative integer`);
      }
    }
    const all = this.load();
    let matches = all.filter((entry) => kind === undefined || entry.kind === kind);
    const totalMatching = matches.length;
    const forward = afterSeq !== undefined;
    if (forward) matches = matches.filter((entry) => entry.seq > afterSeq);
    else if (beforeSeq !== undefined) matches = matches.filter((entry) => entry.seq < beforeSeq);

    const window = forward
      ? matches.slice(0, limit)
      : matches.slice(-limit);
    // Backward reads also need to tell the caller how to get back to newer
    // entries beyond the requested range (e.g. after paging into old history).
    const newerOutsideWindow = forward || window.length === 0
      ? 0
      : all.filter((entry) => (kind === undefined || entry.kind === kind)
        && entry.seq > window[window.length - 1].seq).length;
    return {
      path: this.path,
      allCount: all.length,
      totalMatching,
      /** Entries after the candidate window, before output-budget trimming. */
      candidates: window,
      omittedByLimitBefore: forward ? 0 : Math.max(0, matches.length - window.length),
      omittedByLimitAfter: forward ? Math.max(0, matches.length - window.length) : 0,
      newerOutsideWindow,
      forward,
    };
  }
}

function sameList(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Bounded display: keep the newest entries that fit, or earliest for a forward catch-up. */
export function formatRead(selection, { budgetChars = MAX_READ_CHARS } = {}) {
  const { candidates, path, allCount, totalMatching, forward } = selection;
  const omittedByLimitBefore = selection.omittedByLimitBefore ?? 0;
  const omittedByLimitAfter = selection.omittedByLimitAfter ?? 0;
  const newerOutsideWindow = selection.newerOutsideWindow ?? 0;
  const head = [
    `Handoff ledger: ${path}`,
    `Total ${allCount} entries; ${totalMatching} match the filter.`,
  ];
  if (candidates.length === 0) {
    return [...head, 'No matching handoff entries.'].join('\n');
  }
  const render = (entry) => {
    const lines = [`[${entry.id}] ${entry.at} · ${entry.kind}`, entry.text];
    if (entry.refs.length > 0) lines.push(`refs: ${entry.refs.join(' | ')}`);
    return lines.join('\n');
  };
  const rendered = candidates.map((entry) => ({ entry, text: render(entry) }));
  const footerReserve = 360;
  const available = Math.max(200, budgetChars - head.join('\n').length - 2 - footerReserve);
  let selected;
  if (forward) {
    selected = [];
    let used = 0;
    for (const item of rendered) {
      const cost = item.text.length + 2;
      if (used + cost > available) break;
      selected.push(item);
      used += cost;
    }
  } else {
    selected = [];
    let used = 0;
    for (let i = rendered.length - 1; i >= 0; i -= 1) {
      const item = rendered[i];
      const cost = item.text.length + 2;
      if (used + cost > available) break;
      selected.unshift(item);
      used += cost;
    }
  }
  // Every single entry can be at most ~2500 chars, below the available budget.
  // This fallback only matters for very long workspace paths hitting the cap.
  if (selected.length === 0) selected = [rendered[forward ? 0 : rendered.length - 1]];

  const compose = () => {
    const first = selected[0].entry.seq;
    const last = selected[selected.length - 1].entry.seq;
    const trimmedNewer = rendered.filter((item) => item.entry.seq > last).length;
    const trimmedOlder = rendered.filter((item) => item.entry.seq < first).length;
    const omittedNewer = trimmedNewer + omittedByLimitAfter + newerOutsideWindow;
    const omittedOlder = trimmedOlder + omittedByLimitBefore;
    const showLine = `Showing ${selected[0].entry.id}–${selected[selected.length - 1].entry.id} (${selected.length} of ${candidates.length} in the requested window).`;
    const tail = [];
    if (omittedOlder > 0) tail.push(`Older entries omitted (${omittedOlder}); beforeSeq=${first} reads the previous batch.`);
    if (omittedNewer > 0) tail.push(`Newer entries omitted (${omittedNewer}); afterSeq=${last} continues forward.`);
    if (tail.length === 0) tail.push('No further entries in this direction.');
    const text = [[...head, showLine].join('\n'), ...selected.map((item) => item.text), tail.join('\n')].join('\n\n');
    return { text, omittedOlder, omittedNewer };
  };

  let result = compose();
  // Pathological long paths can still exceed the budget; keep the newest
  // fitting entry (or earliest in forward mode) and report the rest.
  while (result.text.length > budgetChars && selected.length > 1) {
    if (forward) selected.pop();
    else selected.shift();
    result = compose();
  }
  return result.text;
}

/**
 * Filter ledgers from the outside world before they enter the conversation.
 * For each kind, keep only the newest entries not replaced by a superseding
 * entry; fall back to the newest entries when all of a kind are superseded.
 * Output respects budgetChars and reports which entries were dropped.
 */
export function formatBrief(entries, { budgetChars = MAX_BRIEF_CHARS, limits = BRIEF_LIMITS, path = '' } = {}) {
  if (entries.length === 0) {
    return `Handoff ledger: ${path}\nNo entries yet.`;
  }
  const replacedBy = supersededMap(entries);
  const active = entries.filter((entry) => !replacedBy.has(entry.id));
  const dropped = entries.length - active.length;
  const selected = [];
  for (const kind of BRIEF_KIND_ORDER) {
    const ofKind = active.filter((entry) => entry.kind === kind);
    const max = limits[kind] ?? 0;
    if (max > 0 && ofKind.length > 0) selected.push(...ofKind.slice(-max));
  }
  const head = [
    `Handoff ledger: ${path}`,
    `Total ${entries.length} entries; ${active.length} active; ${dropped} superseded.`,
  ];
  if (selected.length === 0) {
    return [...head, 'No active entries in the requested brief.'].join('\n');
  }
  const render = (entry) => {
    const lines = [`[${entry.id}] ${entry.at} · ${entry.kind}`, entry.text];
    if (entry.refs.length > 0) lines.push(`refs: ${entry.refs.join(' | ')}`);
    if ((entry.checks ?? []).length > 0) lines.push(`checks: ${entry.checks.join(' | ')}`);
    return lines.join('\n');
  };
  const footerReserve = 200;
  const available = Math.max(200, budgetChars - head.join('\n').length - 2 - footerReserve);
  const kept = [];
  let used = 0;
  for (const entry of selected) {
    const text = render(entry);
    const cost = text.length + 2;
    if (used + cost > available) continue;
    kept.push(text);
    used += cost;
  }
  const omitted = selected.length - kept.length + active.length - selected.length;
  const tail = [...head];
  if (omitted > 0) tail.push(`${omitted} active entries omitted from the brief; handoff_read reads them.`);
  return [...tail, ...kept].join('\n\n');
}

/** Split a ref into a workspace-relative path (or null for non-path locators) and an optional line number. */
export function parseRef(workspace, raw) {
  if (typeof raw !== 'string') return { file: null, line: null };
  let ref = raw.trim();
  if (ref.length === 0 || /^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) return { file: null, line: null };
  if (/^\[?seq\b/i.test(ref) || /^evt\b/i.test(ref)) return { file: null, line: null };
  let line = null;
  const lineMatch = /#L(\d+)(?:-L?(\d+))?$/.exec(ref);
  if (lineMatch) {
    line = Number(lineMatch[1]);
    ref = ref.slice(0, lineMatch.index);
  } else {
    // `path:12` or `path:12-14`; a drive letter colon (C:\...) sits at index 1
    // and can never be the trailing line-number colon.
    const colonMatch = /:(\d+)(?:-L?(\d+))?$/.exec(ref);
    if (colonMatch && colonMatch.index > 1) {
      line = Number(colonMatch[1]);
      ref = ref.slice(0, colonMatch.index);
    }
  }
  if (ref.length === 0 || ref.includes('\u0000')) return { file: null, line: null };
  const root = resolve(workspace);
  const absolute = isAbsolute(ref) ? ref : resolve(root, ref);
  const rel = relative(root, absolute);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { file: null, line: null };
  // A bare word like "plain-note" or "a.md" without a separator is ambiguous;
  // treat it as a path only when it has an extension or a directory part.
  if (!/[\\/]/.test(ref) && !/\.[A-Za-z0-9]{1,8}$/.test(ref)) return { file: null, line: null };
  return { file: absolute, rel: rel.split(sep).join('/'), line };
}

function sha256File(path) {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    if (stat.size > MAX_ANCHOR_BYTES) return null;
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

export const VERIFY_STATUSES = Object.freeze(['fresh', 'changed', 'missing', 'unanchored', 'stale']);

/** Build anchors for the file refs that resolve inside the workspace; never reads file content into output. */
export function buildAnchors(workspace, refs) {
  const anchors = [];
  for (const ref of refs) {
    const parsed = parseRef(workspace, ref);
    if (!parsed.file) continue;
    const sha256 = sha256File(parsed.file);
    if (sha256) anchors.push({ ref, path: parsed.rel, sha256 });
  }
  return anchors;
}

/**
 * Read-only reference verification: hashes target files, never executes or
 * renders them. Returns compact statuses; target contents never enter output.
 */
export function verifyEntries(entries, workspace, { scope } = {}) {
  const replacedBy = supersededMap(entries);
  let pool = entries;
  if (scope === 'active') pool = entries.filter((entry) => !replacedBy.has(entry.id));
  const results = [];
  for (const entry of pool) {
    const anchors = entry.anchors ?? [];
    const statuses = [];
    if (replacedBy.has(entry.id)) statuses.push('stale');
    if (anchors.length === 0 && entry.refs.length > 0) statuses.push('unanchored');
    for (const anchor of anchors) {
      if (replacedBy.has(entry.id)) continue;
      const file = resolve(workspace, anchor.path);
      const root = resolve(workspace);
      const rel = relative(root, file);
      if (rel === '' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        statuses.push('missing');
        continue;
      }
      const current = sha256File(file);
      if (current === null) statuses.push('missing');
      else if (current === anchor.sha256) statuses.push('fresh');
      else statuses.push('changed');
    }
    results.push({
      id: entry.id,
      kind: entry.kind,
      anchors: anchors.length,
      supersededBy: replacedBy.get(entry.id) ?? null,
      statuses: [...new Set(statuses)],
    });
  }
  return results;
}

/** Summaries only, newest modified first; used when a new session has no ledger of its own. */
export function listWorkspaceLedgers(workspace, max = 8) {
  const root = handoffRoot(workspace);
  if (!existsSync(root)) return [];
  const rows = [];
  for (const dirent of readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory() || !SAFE_SESSION.test(dirent.name)) continue;
    const path = join(root, dirent.name, LEDGER_FILE);
    if (!existsSync(path)) continue;
    try {
      const stat = statSync(path);
      const entries = parseLedger(readFileSync(path, 'utf8'), path);
      const last = entries.length > 0 ? entries[entries.length - 1] : null;
      rows.push({
        session: dirent.name,
        path,
        modifiedAt: stat.mtime.toISOString(),
        entries: entries.length,
        // Metadata only: discovery must not echo ledger contents.
        last: last ? { id: last.id, seq: last.seq, kind: last.kind, at: last.at } : null,
        error: null,
      });
    } catch (error) {
      rows.push({
        session: dirent.name,
        path,
        modifiedAt: null,
        entries: 0,
        last: null,
        error: String(error?.message ?? error),
      });
    }
  }
  rows.sort((a, b) => String(b.modifiedAt ?? '').localeCompare(String(a.modifiedAt ?? '')) || a.session.localeCompare(b.session));
  return rows.slice(0, max);
}
