# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## [0.3.0] - 2026-12-28

### Changed

- DSH 0.4 compatibility: tool registration now exposes only the portable JSON
  Schema subset accepted by DSH 0.4 (`type`, `oneOf`, `properties`, `required`,
  `additionalProperties`, `items`, `enum`, `const`, `description`, `title`,
  `default`, `examples`); range, length and pattern checks moved into each
  tool's `execute` validation.
- `engines.dsh` raised to `^0.4.0-alpha.1`; tests await host `apply()`.
- Omitted or empty `kind`/`view` enum fields materialized as `''` by strict
  DSH schemas are treated as absent.

## [0.2.0] - 2026-12-22

### Added

- `handoff_read` `view: "brief"`: newest active entry per kind with a fixed
  per-kind cap, superseded entries excluded, and a 4000-character hard budget
  that reports overflow instead of silently dropping entries.
- `handoff_read` `view: "verify"`: re-hashes SHA-256 anchors of workspace file
  refs recorded by `handoff_append` and reports `fresh` / `changed` /
  `missing` / `unanchored` / `stale` status lines without reading target
  contents into context. `scope: "all"` includes superseded entries as `stale`.
- Append-only `supersedes` on `handoff_append`: a newer entry hides listed old
  entries from the brief while keeping them on disk; chains are allowed and an
  unknown target id is rejected without writing.
- `checks` on goal/constraint/next entries: up to 6 single-line falsifiable
  conditions, shown in the brief and recorded with the entry.
- `handoff_append` now records byte anchors for workspace file refs.

### Compatibility

- Ledger files and calls from 0.1.0 remain valid: `view` still defaults to
  `recent`, and entries written without the new fields keep their format.

## [0.1.0] - 2026-12-22

### Added

- Initial host-only bundle: standing handoff prompt section plus
  `handoff_append` / `handoff_read` tools over the per-session workspace
  Markdown ledger `.dsh/handoff/<session>/HANDOFF.md`.
- Seven entry kinds (`goal`, `constraint`, `decision`, `artifact`, `deadend`,
  `open`, `next`), bounded `recent` reading with `kind`/`afterSeq`/`beforeSeq`/
  `limit`, duplicate-write detection, and cross-session listing when the
  current session has no ledger yet. Does not modify any compaction plugin.
