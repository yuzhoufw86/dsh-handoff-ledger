/**
 * dsh-handoff-ledger — host-only companion for long DSH sessions.
 * Registers a standing prompt section plus handoff_append / handoff_read.
 * Does not register a compaction backend, edit summaries, or change another
 * plugin's configuration.
 */
import { buildTools, HANDOFF_PROMPT, PROMPT_SECTION } from './src/tools.js';

export const name = 'dsh-handoff-ledger';
export const inject = ['tools', 'systemPrompt', 'workingDirectory'];

const PORTABLE_SCHEMA_KEYS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'const', 'description', 'title', 'default', 'examples',
]);

// Keep range/length/pattern checks in each tool's execute validation. DSH 0.4
// accepts only this portable JSON Schema subset at registration.
function portableSchema(node) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (!PORTABLE_SCHEMA_KEYS.has(key)) continue;
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, portableSchema(child)]));
    } else if (key === 'items' && value && typeof value === 'object') {
      out.items = portableSchema(value);
    } else if (key === 'oneOf' && Array.isArray(value)) {
      out.oneOf = value.map(portableSchema);
    } else {
      out[key] = value;
    }
  }
  return out;
}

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
    ctx.tools.register({
      ...tool,
      parameters: portableSchema(tool.parameters),
      output: { ...tool.output, schema: portableSchema(tool.output.schema) },
    });
  }
}
