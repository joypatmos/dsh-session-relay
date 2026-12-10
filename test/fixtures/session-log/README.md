# Session-log fixtures

Fictional DSH v4 session logs used by `zstd-frames.test.mjs` and `backfill.test.mjs`.

- `session.demo.jsonl` — six lines: the session header, two user messages (a
  scheduled bootstrap delivery and a plugin-injected relay notice), two
  assistant messages.
- `session.demo.jsonl.zstd` — the same lines as **three concatenated zstd
  frames** (two lines per frame), the layout DSH produces when it flushes a
  log more than once.

Every identifier is invented (`session-fixture-0001`, `msg-fixture-0001`) and
the cwd is the placeholder `/workspace-root/demo-project`.
