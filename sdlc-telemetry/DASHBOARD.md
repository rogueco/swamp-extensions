# Local dashboard

From a trusted Swamp controller with the telemetry extension installed, start the
dashboard directly from the package. Keep this terminal running and open
http://127.0.0.1:4191/. The default database is private to the controller. This direct command
is intended for a single-user machine. Other local users can reach loopback.
Prefer the Factory Kit launcher on shared machines. It creates a fresh
login for every start, restricts filesystem permissions and removes its
password file on normal shutdown.

```sh
export PATH="$HOME/.swamp/deno:$PATH"
files=.swamp/pulled-extensions/@rogueco/sdlc-telemetry/files
deno run --no-config --no-lock --no-prompt --allow-read --allow-write \
  --allow-net=127.0.0.1 --allow-sys=statfs --allow-env=TMPDIR,TEMP,TMP \
  --allow-run=swamp,git,/usr/bin/xcrun "$files/dashboard/server.ts" \
  --port 4191 --factory example --repo-dir "$PWD"
```

Choose another `--port` if this one is busy. No Swamp sign-in is needed to view recorded
data. Sync calls the signed-in `swamp` CLI and reports an error without it.

With the optional Factory Kit command, use `factory dashboard add example` and
`factory dashboard start` instead. The dashboard runs separately from the
collector. Sync is the only browser write. Browser POSTs require a matching
loopback origin and X-Dashboard-Sync. Only use trusted controllers. Keep the
server on loopback and avoid exposing it through a proxy. Examples using
`deno task` below are for contributors running the source checkout.

## Try it with sample data

This starts the dashboard on two invented runs in a new temporary directory. Run it
from the same controller, or from a source checkout with `files=.` in this directory.
Nothing is read from your own runs and Sync is switched off.

```sh
export PATH="$HOME/.swamp/deno:$PATH"
files=.swamp/pulled-extensions/@rogueco/sdlc-telemetry/files
demo=$(mktemp -d)
deno run --no-config --no-lock --no-prompt --allow-read --allow-write \
  --allow-net=127.0.0.1 --allow-sys=statfs --allow-env=TMPDIR,TEMP,TMP \
  --allow-run=swamp,git,/usr/bin/xcrun "$files/dashboard/server.ts" \
  --port 4196 --repo-dir "$demo" --seed-demo --offline-demo
```

Open http://127.0.0.1:4196/. In a second terminal, check the API with
`curl http://127.0.0.1:4196/api/summary`. It reports a `runCount` of 2. Stop with Ctrl-C and
delete the temporary directory. Always pair `--seed-demo` with an empty directory,
because it writes the sample runs into the selected database.

## Options

Every option takes one value unless marked as a switch. All are optional, except that each
`--factory` needs a `--repo-dir`.

| Option | Purpose |
| --- | --- |
| `--port` | Loopback port. The server uses 4190 if you leave it out. |
| `--repo-dir` | Controller directory. Defaults to the current directory. |
| `--db` | Database path. Defaults to `.swamp/sdlc-telemetry.sqlite` in the controller. |
| `--factory`, `--label` | Lowercase ID and optional display name. Each `--factory` starts a block for one controller. |
| `--legacy-port` | Second port for one `--factory` block, for example to keep old bookmarks working. |
| `--auto-sync` | Switch. Sync with Swamp in the background every two minutes. |
| `--delivery-repos` | Comma-separated absolute paths of local clones to check for merges. |
| `--watch-root`, `--claude-projects` | Worktree root and Claude project logs. Set both to monitor helpers. |
| `--cache-root` | Second worktree root for cache analysis. Needs the pair above. |
| `--pricing-catalogue` | Catalogue written by `@rogueco/llm-pricing`. Defaults to `llm-pricing/catalogue.json` beside the database. |
| `--improvement-report` | Summary written by Factory Kit's `factory-improve`. Defaults to `.swamp/factory-improve/summary.json` in the controller. |
| `--kit-manifest` | Factory Kit manifest to compare installed versions with. |
| `--simulator-prefix` | Extra simulator name prefix to list, ending in a dash. Repeat for more. |
| `--session-file` | File holding a 48-character lowercase hex password. The user name is `factory`. |
| `--projects` | Comma-separated `name=/path/to.sqlite` databases to compare in Portfolio. Not with `--factory`. |
| `--seed-demo`, `--offline-demo` | Switches. Write the sample runs (not with `--factory`), and turn Sync off. |

With `--factory` blocks, put `--port`, `--auto-sync`, `--pricing-catalogue`,
`--improvement-report`, `--kit-manifest`, `--simulator-prefix` and `--session-file` before the
first block. The others belong inside a block.

## Archived plans

The Rollout view lists current and paused plans by default. Select **Archived
plans** to see retired plans for the same controller. The board shows the
recorded ticket states and budget ledger. Archived plans contribute no live
locks, active leads or pending decisions. Use Factory Kit's `orchestrate archive`
and `orchestrate restore` commands to manage plans from the controller.

## Working on It

```sh
deno task check
deno task lint
deno task test
```

## TLA+ and TLC findings

The dashboard shows formal evidence across recorded history and per ticket.
Select a period and discovery stage to see the affected component, model,
invariant, round, counterexample reference and fix. Times are receipt times
in UTC. Historical entries use the dated source documenting the result.
Unrecorded history is unknown.

During Swamp sync the dashboard reads structured agent output and final gate
receipts for the matching run. A finding uses a single line in the agent response.

```text
TLC_FINDING {"kind":"bug","id":"lost-update","model":"Counter","component":"Shared counter","invariant":"NoLostUpdate","summary":"Two writers read the same value and one increment was lost.","evidence":"docs/formal/counter/README.md#trace-1","round":1,"fix":"abc1234"}
```

Use a stable id per root cause within a project and ticket. A second receipt
can supply a fix without changing first discovery. Round and fix are optional.
Use "incomplete" or "model-error" and a separate id per attempt for other results.
Only report a bug when an intact model exposes a confirmed design or code fault.
A failing exit code alone cannot establish that a product defect exists.
Mutation totals are attempts from named gate results. Legacy wrapper success
alone supplies no count. Reviewed historical evidence can be imported through
recordFormal using its existing run ID and a stable source key.

Evidence stays local in the formal_evidence SQLite table. Run replacement
during sync preserves it. Use Sync Swamp to re-read cached finished runs.

## Operational efficiency

The server polls every 30 seconds when both monitoring paths are set. A browser
can stay closed. In addition to the dashboard alerts the server logs a line when
a helper changes to quiet, silent, stopped or failed. Start from this directory
and substitute the absolute factory and worktree paths for your installation.

```sh
deno task dashboard -- --repo-dir /path/to/factory \
  --db /path/to/factory/.swamp/sdlc-telemetry.sqlite \
  --watch-root /path/to/approved/worktrees --claude-projects "$HOME/.claude/projects"
```

The opt-in reader uses the local factory-deliver index and run files to match
Claude asynchronous helper launches in the exact worktree and stage time window.
It reads local JSONL logs, discards message text and tool contents and stores
the ticket and run, an opaque helper reference, stage, timestamps and incident status in SQLite. Databases from earlier versions can hold session IDs. Purge those rows under your retention policy before sharing a database.
It checks running design, build, verification and repair stages. It also
reconstructs incidents from runs completed within the past day when logs and
worktrees remain available. Unsupported agents, missing launch records and
removed worktrees can leave gaps in coverage. The monitor cannot wake a parent
agent. It never sends a workflow signal or starts work.

Quiet begins at five minutes. At ten minutes the entire interval counts as
silence. Concurrent gaps count once per run. A command can be busy throughout
the gap. Explicit failure and stopped signals are separate. Owner waits are
excluded from live alerts. The last 30 completed runs supply agent time,
owner wait and intervention totals. Formal budgets are imported from final
gate receipts on Swamp sync. Earlier tickets without a budget stay unmeasured.
The three proposed controls and the queue example are local previews only.

## Reconciling delivery outcomes

The operational view keeps the original gate result, tested SHA and workflow
decision separate from later merge evidence. Open **Verification and delivery
outcomes** for test diagnostics, timing risks and model findings by run.
An agent's structured findings are collected even when final checks are missing.
The sync reads versioned Swamp receipts in batches and matches the workflow run
ID. Late evidence is picked up on the next sync. Repeated reads do not add cost
or duplicate findings.

Add `--auto-sync` for background refresh every two minutes, and supply
`--delivery-repos /absolute/repo-a,/absolute/repo-b` to show local merges.
Only those explicit paths are queried. Git reads the last 500 first-parent
merge commits on the local origin/main reference. It does not fetch. Standard
GitHub factory branch merges are matched by ticket and PR number. Each successful
PR receipt is checked against its merge head. The timeline displays the merge once,
on the latest matching successful attempt preceding the merge. Squash, rebase and renamed branches can
leave merge evidence unknown. A later merge never turns a failed check green.

### Work after delivery

Operational efficiency and `GET /api/operations` show follow-up for the last ten finished runs with a delivery outcome. Call share counts recorded agent calls. Spend share divides priced follow-up calls' cost by the cost of all priced calls in those same runs. Missing prices are reported separately. A missing denominator has no percentage. Work outside captured receipts is invisible. The dashboard uses receipt time relative to workflow completion, allowing five seconds for tagged workflow receipts to flush.

A PR-ready outcome needs a passing receipt on the same GitHub head. Where a two-parent merge from a factory branch is available on local origin/main, the dashboard compares the second parent to that receipt. Older runs without head evidence cannot establish readiness. Squash and rebase merges cannot be inferred from that history.

The adoption panel fixes the window to the first ten finished delivery runs (excluding Design Only) tagged verified-pr-v2 by orchestration. This includes failures and cancellations before a delivery outcome is saved. Active runs stay out of the window. The numerator includes all known call cost for these runs, including repairs and failed deliveries. The denominator counts distinct repository and PR number pairs with verified heads. An empty denominator displays no estimate. Later receipts can revise costs or invalidate evidence without rotating in newer deliveries.

## Cost & Efficiency

Open `/#cost-efficiency` on a local dashboard or use `GET /api/efficiency?month=2026-12`. Each view covers the selected factory. Calls are grouped by start month in UTC and include incomplete runs. Recorded model costs may include subscription usage. Prices, token counts, cache counts and turns each have their own coverage. Cache read share divides reads by the sum of uncached input, writes and reads on calls reporting all three fields.

Per merged ticket uses all calls in the selected month for work items with recorded merge evidence, including retry runs. The merge may have happened later. The denominator counts distinct work items once. Repeat attempts, repair roles and calls after the workflow can overlap. Workflow authentication mode comes from the latest Swamp history sync and cannot establish billing.

Each fraction shows how many calls supplied that field. Missing values stay unknown, including failed calls without usage. Multiple models can participate in one call. Model rows use their reported breakdown when it reconciles with the receipt. Overall counts, prices and turns use the parent call once. Reasoning tokens are shown separately and never added to output.

Sync also collects standalone review receipts by model instance, resource name and version. They count toward monthly usage and stay outside delivery averages until linked to a workflow. The dashboard stores numeric usage and attribution for these reviews without saving the review text. Older text-only fallback reviews have no recoverable token counts.

### Ticket and rollout costs

Recent Runs shows the API equivalent of each run. Open a run to compare its
reported cost, added estimates, linked supervisor turns and pricing coverage
with all synced attempts for that project and work item. The rollout groups calls
by distinct project and work item. It leaves ambiguous, unbound costs out.
Recent Runs shows up to 100 records. Lifetime totals include older records.

Manual Sync can update a running or awaiting-design node only through its
unique workflow ID or launcher reservation. It preserves owner decisions
and ignores unclaimed attempts. A cancelled attempt releases its slot as
failed. Legacy unbound nodes need manual reconciliation by the owner. Its budget ledger stays separate. Cost & Efficiency groups
by call month in UTC, so a ticket crossing months can show a lower figure there.
A missing amount is unknown. Estimates are never stored as spend.

Opt in to local Claude supervisor attribution with a private
`.swamp/factory-costs.json` in each controller. Set `claudeProject` to its
exact controller directory such as `/example/.claude/projects/-example-controller`.
Omit that field to disable scanning. Only top-level assistant requests at the
controller with a recognised command tied to a unique run UUID contribute.
The reader rejects ambiguous commands, subagent traffic and known workflow
sessions. It deduplicates streamed requests, includes one-hour writes where
reported and retains numeric counts and references in memory. By this attribution feature, no transcript
text or session identifiers are added to dashboard responses or SQLite.
This is partial coverage. Conversations without a qualifying tool call are
excluded. Each linked turn contributes once, including after delivery.

Factory Kit's offline run summary uses matching copies of
`extensions/behaviors/_lib/accounting.ts` and `price_reader.ts`.

### Optional shared LLM pricing

The pricing extension is optional and distributed separately. Pass `--pricing-catalogue /absolute/path/to/catalogue.json` to the dashboard. The default is `llm-pricing/catalogue.json` beside the telemetry database. A missing catalogue leaves reported data available. The dashboard reads a local JSON snapshot from `@rogueco/llm-pricing` and never downloads prices or writes estimates to receipts.

API equivalent includes each reported price once, including zero, plus token estimates for unpriced calls. A call with no applicable rate or missing input or output stays outside the total. Earlier calls may use the first observed snapshot, labelled retrospective. Cache and context assumptions are shown in the UI. No part of this estimate establishes a subscription charge, API bill or spending limit.

`extensions/behaviors/_lib/price_reader.ts` is a standalone copy of the extension’s public reader. When changing it, copy `../llm-pricing/extensions/behaviors/_lib/pricing.ts` into that file and run `deno task test` from this directory. A test checks parity when both projects are present.

### Optional billing evidence

The dashboard can read a local `sdlc-billing.json` beside its SQLite file. Use only reconciled, factory-specific USD figures and explicit funding evidence. No account connection is made. Do not include credentials. Missing evidence stays unknown. This example is synthetic.

```json
{
  "months": {
    "2026-12": {
      "asOf": "2026-12-19T08:00:00Z",
      "apiUsd": 4.5,
      "budgetUsd": 25,
      "batchSavingsUsd": 0.5
    }
  },
  "calls": [
    {"runId":"example-run","callId":"example-call","source":"subscription"}
  ]
}
```

Use one entry per run and call pair. Supported sources are `subscription`, `api` and `overage`. Invalid or duplicate entries disable billing figures. The monthly remainder is the allocation less reported charges at the snapshot date. It does not enforce a spending cap or query a provider's live balance. The API returns aggregate funding counts only.

## Share a dashboard across controllers

Start one loopback server with a separate block for each local controller.

```sh
deno task dashboard --port 4191 --auto-sync \
  --factory app --label App --repo-dir /path/to/app-controller \
  --factory web --label Web --repo-dir /path/to/web-controller --legacy-port 4200
```

The first controller opens at the root. Select **Active factory** to keep the same
section when switching, or bookmark a URL such as `/factory/web/#rollout`.
The portfolio links directly to each rollout. A `--legacy-port` redirects browser bookmarks
and serves that factory's API. Machine and Portfolio share an inventory.

Each factory defaults to `.swamp/sdlc-telemetry.sqlite` under its controller.
Set `--db`, `--delivery-repos`, and the optional `--watch-root` and
`--claude-projects` pair inside the appropriate block. Keep pricing and shared
report options before the first block. Only configured IDs can select a factory.
The shared UI allows Sync as its only write. Each tab sends requests to its own
factory path, including `POST /factory/web/api/sync?force=true`.
The original single-controller command with optional `--projects` still works.

## Measure Claude cache rebuilds

Open Cost & Efficiency or use `GET /api/cache?month=2026-12`. The server reads
local usage records on demand after Swamp sync. Enable this per controller
with the watcher pair `--watch-root` and `--claude-projects`. An optional
`--cache-root` adds a second worktree root for this analysis only. No watcher
means no transcript scanning. Only Claude calls with a linked receipt, matching
worktree, workflow and session ID are included. The API returns ticket IDs,
stage, timing, inferred tool category and numeric usage. It omits prompts, raw
commands, paths and session IDs. The process caches extracted metadata in memory.

Each gap uses adjacent distinct request timestamps within one session and model.
A likely expiry needs an observed lifetime on the prior write, a gap at least
that long and a replacement of at least 1,024 tokens and half the prior cached
prefix. The inferred token count is the smaller of new writes and the drop from
the previous reads plus writes to current reads. Responses give approximate
timing. Compaction and other prefix changes can also cause misses. The previous
tool label is a clue, not causal evidence. First writes on retries or after an
owner response are counted separately. Mixed or missing lifetimes, unmatched
sessions and missing transcripts limit coverage. Tickets launched
with Factory Kit's `longHelperTrial` input appear as a separate pilot group,
which includes all helpers on those tickets. Check actual 5-minute and 1-hour writes.

The catalogue prices rewritten tokens at the observed new lifetime and context
tier. Extra cost deducts the price of a hit. Missing rates leave a gap in coverage.
Retrospective estimates use the earliest available snapshot. Values do not add
to recorded spend and do not represent a subscription invoice.

## Navigate the dashboard

Runs opens first. Select a ticket to see its replay. Back returns to the
same search, filters and page. The sidebar becomes a section selector on
narrow screens. Each section has a bookmarkable link.

- **Delivery** includes Runs, Operations, Rollout and Portfolio.
- **Analysis** includes Performance, TLA+ / TLC, Static analysis, Cost &
  efficiency and Improvement.
- **System** includes Machine, shared across all local factories.

Low space and helper alerts link to their respective sections. Sync Swamp
remains the only control that requests changes.

## Disk usage and cleanup

Open Machine at `/#resources` or read `GET /api/resources` on any portfolio dashboard.
The readings cover the machine running the dashboard. Count them once across projects.
Only the Machine page requests the full inventory. It refreshes every five
minutes while visible. Other pages check free space with `GET /api/disk`
without scanning directories or querying simulators. Machine lists TLC folder
names relative to the temporary directory, sizes and last changes. It flags less than 10%
available space and temporary folders or simulator records older than 24 hours.
Age alone does not prove abandonment. Scans of recognised temporary folders
skip symlinks and stop after 100,000 entries. Partial results are lower bounds.

Device sizes come from read-only `xcrun simctl list devices --json` on macOS.
Names starting with `factory-` identify candidates for inspection. Add `--simulator-prefix custom-ios-` for each other prefix your projects use. This machine-wide setting only changes the inventory filter.
The expected device name comes from the record filename. A name match is
a hint. Only the factory runner can verify a device's creation record. The dashboard
reads the last successful cleanup timestamps and open simulator record counts
under each controller's `.swamp` directory. Missing reports stay unknown.
