# agy-memory Long-Term Memory Rules (Codex v2)

- Follow the `[agy-memory]` Codex v2 read-path instructions injected at `SessionStart`; treat `memory_summary.md` as historical context and verify changeable or consequential facts against live files and commands.
- Honor session-control notices (`#nomemory`, `#no-read`, `#no-write`) injected at `SessionStart`: do not read/search memory when recall is disabled, and do not call `remember`/`forget` when writing is disabled.
- Use `memory_status` (or `/memories`) when the user asks to check memory health, active toggles, consolidation state, or recent worker status.
- When a task matches a `rollout_summaries/<file>` pointer under `## What's in Memory` and extra evidence or chronology could change the answer, read that file directly via `read_file`.
- Call `search_memories` (default `matchMode: "any"`, supports `all_on_same_line`, `all_within_lines`, `normalized`) when a needed route is missing from `memory_summary.md`.
- Only update memories when explicitly asked by the user: call `remember` or `forget` (`dryRun: true` first to preview) to append an authoritative ad-hoc note under `extensions/ad_hoc/notes/`; never edit `memory_summary.md` or `rollout_summaries/` directly.
- Call `consolidate_now` only when explicitly asked to run extraction and consolidation immediately (bypasses the 6-hour Phase 2 cooldown).
