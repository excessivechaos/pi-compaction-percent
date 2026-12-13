# Changelog

## 2.9.1

- **Esc no longer pauses automatic compaction.** Canceling a compaction stopped it and also wrote a
  `compaction-percent:paused` entry into the session. That entry was re-read on resume, so the pause
  outlived restarts and compaction stayed silently off. Seen on session `01a26bc3`: an idle bust
  compaction at 161k was canceled at 21:33, and the context then grew past soft and hard to 413k
  across a quota stop and a restart. Now Esc only stops the attempt in hand, and the next qualifying
  boundary compacts again. Old pause entries are ignored, so affected sessions recover on their own.
- **Esc on an upfront compaction sends the message.** Before, it was swallowed and put back in the
  editor.
- **A failed summary backs off 60 s instead of pausing.** The backoff is kept in memory only, and
  `/compact-pct` status shows it while it lasts.

## 2.9.0

- **Summariser thinking can be set per model.** `compactionThinkingByModel` overrides the default
  `compactionThinking`, so a fallback can use a different effort from the primary.
  `/compact-pct thinking-model provider/model=level,...` updates the overrides.

## 2.8.3

- **A slow upfront compaction is no longer reported as a failure.** On a model switch, the first
  request is held on the compaction pi has already started, so returning at the old 300 s ceiling
  released nothing — it only replaced an honest "still working" with a false "could not compact".
  Measured on session `01a20966`: 231k tokens, `deepseek-v4.1-flash` at `max`, 364 s; the notice said
  "could not compact … in 300.0s" and the compaction wrote its summary 64 s later, with the request
  going out compacted (57k written) as intended. Now: at 300 s the extension says it is still
  compacting and keeps waiting; at 900 s it stops waiting and says the summary may still land.
  Neither is a `warning`; only a real `onError` says "could not".
- **A failed or still-running upfront compaction backs off 60 s**, like the boundary path, so the
  next boundary cannot start a second summary while the first may yet land.


## 2.8.2

- **A keepalive warm counts as cache activity.** `expired` was measured from the last assistant
  message, so a session that `pi-cache-keepalive` had warmed every 51 minutes still read as cold once
  that message was older than the TTL — and above `bustTokens` that compacted a warm session.
  Measured on this workstation: six warms at $0.047 kept a 234,754-token prefix alive from 11:45 to
  16:00 while a questionnaire waited; the answer arrived at 16:25, the last assistant message was
  5 h 32 m old, `bust:expired` fired, and the compaction rewrote 42,165 tokens at 1 h rates for
  $0.346 — throwing away the $0.282 of warms. The new `freshnessAnchor()` takes the newer of the last
  completed request and the last successful keepalive warm. A warm counts only when it reports `ok`,
  read the cache, and names the model the next request will use; a `compaction`, `context_edit` or
  `branch_summary` retires every warm that precedes it, because those entries replace the payload the
  warm had captured. The boundary and up-front log lines gained `src=assistant|keepalive`. Replayed
  on the incident's session: at 16:25:54 the anchor is now `keepalive@16:00:57` (25 m, warm) instead
  of `10:54:10` (332 m, cold).


## 2.8.1

- **The wire prompt is read from `input` too.** Responses-style payloads (`openai-codex`,
  `openai-responses`) carry the system prompt as a leading item in `input`, not in `system`,
  `instructions` or `messages` — so on 1.6.0 a codex session recorded `sees: "none"` and drift
  detection silently fell back to the local render. The scan now covers `input`, skips the
  `developer` tool-addition markers that carry no text, and does not assume the prompt is the
  first item.


## 2.8.0

- **`compactionThinking`, and a measured default for the summariser.** The thinking level was hard
  coded to `off`. It is now a setting, and this workstation runs `max`. Measured on a real 94.5k
  prefix (232 messages) with `deepseek-v4.1-flash`, same prompt, both arms: `off` wrote 19,881 chars
  in 41.6 s for $0.0122; `max` spent 1,506 reasoning tokens, wrote 25,650 chars in 65.4 s for
  $0.0141 — +24 s, +$0.002, +29% summary, and 148 distinct numeric details against 113 (exact costs,
  version numbers, window sizes). Deepseek's `max` is terse; the earlier assumption of ~10k reasoning
  tokens was wrong by 6×, which is what made this affordable on the blocking path.
- **The upfront ceiling moves from 180 s to 300 s** so a `max` summary of a larger prefix cannot be
  abandoned mid-flight — that would pay the summary *and* the cold write it was meant to avoid.
- `/compact-pct thinking <level>` sets the level; status shows it next to the summariser list.
- `scripts/summariser-thinking.mjs` replays a session through several levels and reports time,
  reasoning tokens, cost and the summaries themselves.


## 2.7.1

- **The wire prompt can arrive as the `developer` role.** OpenAI reasoning models put the system
  prompt in `messages[0]` with role `developer`, so `wireSystemPrompt` now accepts that spelling
  too. Without it those providers fall back to the local prompt, which is the pre-2.7.0 behaviour.


## 2.7.0

- **Drift is measured against the prompt the provider was sent.** `before_provider_request` now
  fingerprints the system prompt in the request payload (`system` for messages-style APIs,
  `instructions` for responses-style ones) instead of `ctx.getSystemPrompt()`. Those are not always
  the same string: pi re-renders the local prompt as the tool loadout changes, while the head the
  cache was built on is the one already in the transcript. A resumed 163k session compacted on that
  difference and then read 162,458 tokens from cache — the drift was local only.
- **An unusable baseline holds instead of spending.** The record keeps both views (`local`, `wire`)
  and how they related (`sees`: `exact`, `contains`, `differs`). Drift is claimed only from a record
  that saw the local render inside the payload; anything else logs `drift-unconfirmed … action=hold`.
  Records written before this version have no wire view and therefore hold too — they heal on the
  first request.
- **The mismatch is logged once per session**, with the first differing byte and 20 characters either
  side (`drift-source local=… wire=… first-diff=… local@=… wire@=…`), so the next occurrence is an
  explanation rather than a guess. Needs `PI_COMPACTION_PERCENT_LOG`.


## 2.6.0

- **A compaction says so.** The slow part of a boundary compaction is the summary itself, which runs
  before the handler returns, and a resumed session compacts before its first request — in both the
  UI sits idle for as long as the summariser takes, which reads as a hang. A footer line now states
  what is happening and for how long: `⧗ compacting soft · 240k · 12s`, ticking once a second, with
  the tier (`soft`/`hard`/`bust:expired`/`resume`/`switch`/`aborted-run`) and the context size. It
  clears when the summary succeeds, fails, or times out, and is never painted for a dry run.


## 2.5.0

- **A user model switch is a bust of its own.** `model_select` with source `set` or `cycle` marks the
  next decision as `bust: "switch"`: the model the user just picked has never seen this prefix, so the
  next request writes all of it. Works for any pair of selected models — `opus -> router/*`,
  `router/* -> opus`, or two concrete models — because the comparison is on the *selected* model.
- **The router's internal choices are not switches.** It registers virtual models and resolves per
  request; it never calls `setModel`, so it emits no `model_select`. The extension sees no event and
  does nothing, which is the point: routing is not a user decision.
- A switch is decided when the next run starts (`before_agent_start`), not when it happens: switching
  and switching back without sending a message costs nothing. A switch followed by a reload is picked
  up at `session_start` by comparing the recorded selected model with the current one.
- Consumed once per switch, whether or not it fires: below the line there is nothing to compact, and a
  flag left over would later look like a bust on a warm cache.

## 2.4.0

- **One "known bust" trigger.** `cacheCold` becomes `bust: "expired" | "drift"`, decided by a single
  `bustTokens` line (default 150k) instead of a band under the soft line. A bust is expensive in
  proportion to the context, not to the window, so the line is its own setting: above it, compact
  before the next request and pay one summary plus a small write instead of a full-prefix rewrite.
- **Drift detection.** The system prompt is fingerprinted on every request and recorded in a
  `compaction-percent:prompt` entry (once per changed prompt, not per request). At `session_start`
  the current fingerprint is compared with the recorded one: a re-read `AGENTS.md` — or a pi upgrade
  changing the docs path — under a warm cache used to cost a whole-prefix write (measured $1.61 on a
  240k session); it now compacts first at 150k+.
- No baseline (a session written before this version) is never treated as drift: the first start
  records one, the next compares against it.

## 2.3.0

- **The lines are token counts, not percentages of the window.** `softTokens` (250k) and `hardTokens`
  (300k) apply to every model that can hold them: a 500k window now compacts at 250k instead of at 25%
  of its window (125k). Only the ceiling moves — a model that cannot hold the hard line uses
  `hardWindowFraction` (90%) of its window, and the soft line keeps `softGapTokens` below it (capped at
  a quarter of the hard line for very small windows).
- `marginPercent` became `marginTokens` (50k): the switch margin and the cold-cache band are now
  absolute too, so they do not shrink to 25k on a 500k model.
- Commands take counts with `k`/`m` suffixes: `/compact-pct 250k`, `/compact-pct hard 300k`,
  `/compact-pct margin 50k`, plus `/compact-pct fraction 0.9` for the ceiling.
- `percent` / `forcedPercent` / `marginPercent` are no longer read. An old config file is ignored and
  the defaults apply, so a session that edits the file by hand should be updated once.

## 2.2.2

- Compact before a request that would write the whole prefix anyway. When the provider's cache entry
  has expired (the model's `promptCache` tier — one hour under `PI_CACHE_RETENTION=long`) and the
  context is within `marginPercent` (5 points) of the soft line, the boundary compacts even though it
  is below the line. Observed: an unanswered question sat for 62 minutes, then the turn that answered
  it paid a full write of the whole context.
- The age is measured from the last assistant message, not the last session entry: a long-running
  tool does not refresh a provider cache entry, so a tool result two hours later still means cold.

## 2.2.1

- Compact **before the first request** after a resume, and after an aborted run. Both reach the next
  turn with no boundary in between: a resumed session never ran `agent_before_settle`, and pi skips
  that hook entirely for an aborted run. A 607k-token resume was therefore billed as a full cold
  write ($4.86 at 1-hour retention) and hard-compacted twenty seconds later.
- The upfront path uses `ctx.compact()`: nothing is running at `session_start` or `agent_settled`, so
  there is no continuation to abort. It summarises through the same `session_before_compact` handler,
  blocks the first message until it finishes, and gives up after 180 s rather than hanging.

## 2.2.0

- Removed the footer segment and the `statusLine` key: pi's own footer already shows the context
  window, and a second number next to it was noise. `/compact-pct status` still reports the next
  model, the window, both lines and the summarisers.

## 2.1.0

- `compactionModels`: an ordered list of summarisers instead of one hard-coded model. Tried until one
  answers, so a quota-blocked provider or a stale key moves to the next entry.
- `"current"` stands for the model the session is already using (the router's next model when it is
  known), so a list can always end in something that works. `[]` means pi native.
- `/compact-pct model a,b,current` edits the list; `/compact-pct model none` hands summarising back to pi.
- A single `compactionModel` from 2.0 is still read as a one-item list.

## 2.0.0

- Two thresholds: soft (`percent`, 40) at run end / before a switch, hard (`forcedPercent`, 60) between
  turns of a tool loop. `marginPercent` lowers the soft line on a switch only.
- Windows come from the model that will serve the **next** request (live accessor / `router:next`
  from pi-subscription-router), so a fallback to a smaller model is compacted *before* it, not after.
- Compaction is a boundary draft (`agent_before_settle`, `turn_end`), never `ctx.compact()`, so it
  neither aborts the run nor drops the router's continuation.
- Summaries by `compactionModel` (default `router/compact`); `/compact` and overflow use it via
  `session_before_compact`, falling back to pi's model if it is unavailable.
- Cut computed on pi's projection; previous summary carried forward; never splits a tool call/result.
- Effectiveness guard, failure backoff, `PI_COMPACTION_PERCENT_LOG`.
- Removed: `agent_settled` + `ctx.compact()`, `windowStrategy` experiment.

## 1.0.0

Percentage trigger with `/compaction-percent`.
