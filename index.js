/**
 * dsh-handoff-ledger — host-only companion for long DSH sessions.
 * Registers a standing prompt section plus handoff_append / handoff_read.
 * Does not register a compaction backend, edit summaries, or change another
 * plugin's configuration.
 */
import { buildTools, HANDOFF_PROMPT, PROMPT_SECTION } from './src/tools.js';

export const name = 'dsh-handoff-ledger';
export const inject = ['tools', 'systemPrompt', 'workingDirectory'];

export function apply(ctx, _config = {}) {
  // Placement is deliberately between deployment persona (0), plan policy
  // (500) / team policy (600) and tool guidance; it is not a replacement
  // system prompt section. interpolate:false keeps literal braces untouched.
  // section() keeps its registration in its own fiber-owned effect; the
  // returned disposer is managed there, so it is not wrapped a second time.
  ctx.systemPrompt.section({
    name: PROMPT_SECTION,
    order: 700,
    interpolate: false,
    text: HANDOFF_PROMPT,
  });
  for (const tool of buildTools(ctx)) {
    ctx.tools.register(tool);
  }
}
