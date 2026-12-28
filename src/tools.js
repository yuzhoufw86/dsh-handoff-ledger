/** Tool definitions and standing prompt. Plain host tools, no DSH package imports. */
import {
  BRIEF_LIMITS,
  DEFAULT_READ_LIMIT,
  HANDOFF_KINDS,
  MAX_BRIEF_CHARS,
  MAX_CHECKS,
  MAX_CHECK_CHARS,
  MAX_READ_LIMIT,
  MAX_READ_CHARS,
  MAX_REFS,
  MAX_REF_CHARS,
  MAX_REFS_TOTAL_CHARS,
  MAX_SUPERSEDES,
  MAX_TEXT_CHARS,
  HandoffLedger,
  formatBrief,
  formatRead,
  isHandoffKind,
  listWorkspaceLedgers,
  sessionKey,
  supersededMap,
  verifyEntries,
} from './ledger.js';

export const PROMPT_SECTION = 'dsh-handoff-ledger:rules';
export const HANDOFF_PROMPT = [
  '## Handoff ledger (long sessions)',
  'When a stage produces durable facts, record them with `handoff_append` in the workspace ledger; do not paste logs, full outputs, or secrets. The ledger lives in `.dsh/handoff/<session>/HANDOFF.md` and survives compaction independently of chat history.',
  'Kinds: goal (current objective), constraint (hard limit), decision (settled choice + reason), artifact (durable file/path and line or verification locator), deadend (failed attempt + lesson), open (unresolved question), next (next concrete step).',
  'Append only settled, useful facts, one per entry; check for an existing entry before repeating one. Revise a fact by appending a newer entry with `supersedes: ["E0001"]` instead of stacking near-duplicates; old entries stay on disk as history but drop out of the brief. Keep text concise and put large material in files, leaving locators in refs.',
  'For goal/constraint/next entries add `checks`: one-line, falsifiable conditions that would prove the item is not done or the constraint was violated. This keeps the ledger from becoming slogans.',
  'To resume or recover context after compaction, first call `handoff_read` with `view:"brief"` for this session: it returns only the newest active entries per kind within a 4000-char budget. Then read only the needed kind or cursor window (`afterSeq`/`beforeSeq`) with `view:"recent"`. Run `view:"verify"` to check whether file-backed refs changed since recording (`fresh`/`changed`/`missing`/`unanchored`/`stale`); re-check changed refs before citing them. Do not re-read whole documents or the whole ledger unless verification requires it. Do not change or reimplement the compaction plugin: the ledger complements it.',
].join('\n');

function textBlocks(value) {
  return [{ type: 'text', text: value }];
}

const output = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { report: { type: 'string' } },
    required: ['report'],
  },
  render: (_args, value) => textBlocks(String(value?.report ?? '')),
};

function validate(spec, args, where) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error(`${where}: expected an object`);
  for (const key of spec.required ?? []) {
    if (args[key] === undefined) throw new Error(`${where}: required field missing: ${key}`);
  }
  for (const [key, rule] of Object.entries(spec.properties)) {
    const value = args[key];
    if (value === undefined) continue;
    const { type, items, enum: choices, minimum, maximum, pattern } = rule;
    if (items) {
      if (!Array.isArray(value) || value.some((one) => typeof one !== 'string' || (pattern && !new RegExp(pattern).test(one)))) {
        throw new Error(`${where}: each refs item must be a string`);
      }
    } else if (type === 'integer' && !Number.isInteger(value)
      || type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))
      || type === 'string' && typeof value !== 'string'
      || type !== 'integer' && type !== 'number' && type !== 'string' && type !== 'array' && typeof value !== type) {
      throw new Error(`${where}: expected ${type}: ${key}`);
    }
    if ((minimum !== undefined && value < minimum) || (maximum !== undefined && value > maximum)) {
      throw new Error(`${where}: numeric limits violated: ${key}`);
    }
    if (type !== 'array' && type !== 'number' && type !== 'integer' && choices && !choices.includes(value)) {
      throw new Error(`${where}: invalid choice: ${key}`);
    }
  }
  return args;
}

function requireSession(exec) {
  const id = exec?.agent?.session?.id ?? exec?.agent?.id;
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error('handoff tools require an owning agent session');
  }
  return id;
}

async function getCwd(ctx, exec) {
  const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
  if (typeof cwd !== 'string' || cwd === '') throw new Error('the session working directory is unavailable');
  return cwd;
}

export function buildTools(ctx) {
  const kindDescription = 'One fixed field: goal (current objective) | constraint (hard limit) | decision (settled choice and reason) | artifact (durable file or product locator) | deadend (failed attempt and lesson) | open (unresolved question) | next (next step).';
  const append = {
    name: 'handoff_append',
    description: 'Append one durable handoff fact to this session\'s workspace ledger. Use at stable stage boundaries, not for every small step. Returns only the ledger path, line, and entry id; an identical existing entry is returned unchanged instead of duplicated.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: [...HANDOFF_KINDS], description: kindDescription },
        text: { type: 'string', description: `One concise fact; at most ${MAX_TEXT_CHARS} characters. Put large output in a file, not here. Never write credentials or secrets.` },
        refs: {
          type: 'array',
          description: `Optional locators for the fact (paths with line numbers, IDs, or verification notes): at most ${MAX_REFS} single-line strings, each at most ${MAX_REF_CHARS} chars, combined at most ${MAX_REFS_TOTAL_CHARS} chars.`,
          items: { type: 'string' },
        },
        supersedes: {
          type: 'array',
          description: `Optional IDs of earlier entries this entry replaces (e.g. ["E0001"]); at most ${MAX_SUPERSEDES}. Superseded entries remain on disk but are omitted from view:"brief". Revision is append-only.`,
          items: { type: 'string', pattern: '^[Ee][0-9]{4,}$' },
        },
        checks: {
          type: 'array',
          description: `Optional falsifiable checks for goal/constraint/next entries: one-line conditions that would prove the item is not done or a constraint was violated. At most ${MAX_CHECKS}, each at most ${MAX_CHECK_CHARS} chars.`,
          items: { type: 'string' },
        },
      },
      required: ['kind', 'text'],
    },
    output,
    async execute(args, exec) {
      validate(append.parameters, args, 'handoff_append');
      const cwd = await getCwd(ctx, exec);
      const session = requireSession(exec);
      const ledger = new HandoffLedger({ workspace: cwd, session });
      const result = ledger.append(args);
      const verb = result.duplicate ? 'Already recorded' : 'Recorded';
      const replaced = result.entry.supersedes ?? [];
      const replacedNote = replaced.length > 0 ? `; supersedes ${replaced.join(', ')}` : '';
      const checksNote = (result.entry.checks ?? []).length > 0 ? '; checks recorded' : '';
      return {
        report: `${verb} ${result.entry.id} (${result.entry.kind}) at ${result.path}:${result.line}${replacedNote}${checksNote}${result.duplicate ? '. Identical entry already existed; no duplicate was written.' : '.'}`,
      };
    },
  };

  const read = {
    name: 'handoff_read',
    description: `Read bounded state from the workspace handoff ledger. Defaults to this session's ledger and its latest ${DEFAULT_READ_LIMIT} entries. view:"recent" (default) pages raw entries with afterSeq/beforeSeq; view:"brief" returns only the newest active entries per kind (superseded entries omitted) within ${MAX_BRIEF_CHARS} chars for resuming after compaction; view:"verify" re-hashes file-backed refs and reports fresh/changed/missing/unanchored/stale without printing file contents. After a new session with no own ledger: if one workspace ledger exists it is read automatically, otherwise available session ids are listed. Read only what you need; do not reload full history.`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: { type: 'string', description: 'Optional session id from a previous handoff_read listing. Omit to use the current session ledger.' },
        kind: { type: 'string', enum: [...HANDOFF_KINDS], description: kindDescription + ' Omit for all kinds.' },
        afterSeq: { type: 'integer', minimum: 0, description: 'Forward cursor: return entries with a sequence number greater than this, oldest first. Cannot be combined with beforeSeq.' },
        beforeSeq: { type: 'integer', minimum: 0, description: 'Older-page cursor: return matching entries before this sequence number, taking the latest ones in that older range.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_READ_LIMIT, description: `Maximum entries in this window (1-${MAX_READ_LIMIT}); output is also capped at ${MAX_READ_CHARS} chars and reports any omitted entries.` },
        view: { type: 'string', enum: ['recent', 'brief', 'verify'], description: `recent (default): paged raw entries; brief: newest active entries per kind within ${MAX_BRIEF_CHARS} chars; verify: check whether recorded file refs still match their recorded hashes.` },
        scope: { type: 'string', enum: ['active', 'all'], description: 'For view:"verify" only: active excludes superseded entries; all includes them. Default active.' },
      },
    },
    output,
    async execute(args, exec) {
      validate(read.parameters, args, 'handoff_read');
      const cwd = await getCwd(ctx, exec);
      const ownSession = sessionKey(requireSession(exec));
      args = { ...args };
      if (args.session === '' && !args.view) args.session = undefined;
      let requestedSession = args.session === undefined ? ownSession : sessionKey(args.session);
      let ledger = new HandoffLedger({ workspace: cwd, session: requestedSession });
      let intro = '';
      if (args.session === undefined && !ledger.exists()) {
        const available = listWorkspaceLedgers(cwd);
        if (available.length === 1 && available[0].error === null) {
          requestedSession = available[0].session;
          ledger = new HandoffLedger({ workspace: cwd, session: requestedSession });
          intro = `This session has no ledger yet; reading the only workspace ledger (${requestedSession}). Pass session explicitly for another ledger.\n\n`;
        } else {
          const lines = [`No handoff ledger for current session ${ownSession} in this workspace.`];
          if (available.length === 0) lines.push('No workspace handoff ledgers exist yet. Create one with handoff_append when a durable fact appears.');
          else {
            lines.push('Available workspace ledgers (newest first):');
            for (const row of available) {
              if (row.error) lines.push(`- ${row.session}: unreadable (${row.error})`);
              else lines.push(`- ${row.session}: ${row.entries} entries; modified ${row.modifiedAt}; latest ${row.last ? `${row.last.id} ${row.last.kind}` : 'none'}. Read with handoff_read session="${row.session}".`);
            }
            if (available.length > 8) lines.push('List truncated to 8 newest ledgers.');
          }
          return { report: intro + lines.join('\n') };
        }
      }
      if (!ledger.exists()) {
        return { report: intro + `No handoff ledger exists for session ${requestedSession} in this workspace (${ledger.path}).` };
      }
      const view = args.view ?? 'recent';
      if (view === 'brief') {
        if (args.afterSeq !== undefined || args.beforeSeq !== undefined || args.limit !== undefined) {
          throw new Error('view:"brief" does not accept afterSeq/beforeSeq/limit');
        }
        if (args.scope !== undefined) throw new Error('scope is only valid for view:"verify"');
        const entries = ledger.load().filter((entry) => !args.kind || entry.kind === args.kind);
        const limits = args.kind === undefined ? BRIEF_LIMITS : { [args.kind]: BRIEF_LIMITS[args.kind] };
        return { report: intro + formatBrief(entries, { budgetChars: MAX_BRIEF_CHARS, limits, path: ledger.path }) };
      }
      if (view === 'verify') {
        if (args.afterSeq !== undefined || args.beforeSeq !== undefined || args.limit !== undefined || args.kind !== undefined) {
          throw new Error('view:"verify" does not accept kind/afterSeq/beforeSeq/limit');
        }
        const scope = args.scope ?? 'active';
        const all = ledger.load();
        const results = verifyEntries(all, ledger.workspace, { scope });
        const replacedBy = supersededMap(all);
        const activeCount = all.filter((entry) => !replacedBy.has(entry.id)).length;
        const lines = [`Handoff ledger: ${ledger.path}`, `Verified ${results.length} entries (scope ${scope}); total ${all.length}, active ${activeCount}.`];
        if (results.length === 0) lines.push('No entries to verify.');
        for (const result of results) {
          const status = result.statuses.length > 0 ? result.statuses.join(',') : 'no refs';
          const sup = result.supersededBy ? `; replaced by ${result.supersededBy}` : '';
          lines.push(`${result.id} ${result.kind}: ${status}${sup}`);
        }
        lines.push('fresh=file hash matches at recording; changed/re-hash before citing; missing=file gone or unreadable; unanchored=no workspace file hash; stale=superseded.');
        const digest = lines.join('\n');
        return { report: intro + digest };
      }
      if (args.scope !== undefined) throw new Error('scope is only valid for view:"verify"');
      const selection = ledger.select({
        // Real DSH strict schemas may materialize omitted enum fields as ''.
        kind: args.kind || undefined,
        afterSeq: args.afterSeq,
        beforeSeq: args.beforeSeq,
        limit: args.limit,
      });
      return { report: intro + formatRead(selection, { budgetChars: MAX_READ_CHARS }) };
    },
  };

  return [append, read];
}

export { isHandoffKind };
