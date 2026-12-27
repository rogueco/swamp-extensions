# @rogueco/llm-pricing

Tested with Swamp `20261201.011512.0` on macOS. Check `swamp --version`,
run `swamp auth login` and confirm with `swamp auth whoami` before pulling.
Use a private controller. Earlier CLI versions have not been verified.
For standalone use, after signing in, create an empty private directory,
change into it and run `swamp repo init --tool none`. Skip initialization
inside an existing controller. If you plan to add Factory Kit, follow its
controller setup with Codex or Claude first.

An independent Swamp behaviour for estimating text token costs across OpenAI,
Anthropic and Google. One installation refreshes the catalogue for many readers.
Only sync contacts the public price feeds. No provider key, subscription login,
Squeeze installation or LLM request is required.

## Install in a private controller

Use a current, authenticated Swamp CLI with behavior support. From an initialized Swamp repository, pull the extension and create one instance.

```sh
swamp extension pull @rogueco/llm-pricing
swamp behavior create @rogueco/llm-pricing llm-pricing
```

Set `--global-arg directory=/absolute/path` at creation to move the catalogue.
Run the following examples from the same controller.

```sh
swamp behavior run llm-pricing sync --json
swamp behavior run llm-pricing status --json
```

For a reproducible historical lookup after sync, choose an observed model and
the exact catalogue timestamp. This example uses Python 3 and the default directory.

```sh
query=$(python3 -c 'import json
c=json.load(open(".swamp/llm-pricing/catalogue.json"))
e=next(e for e in c["entries"].values() if e["listed"])
print(json.dumps(dict(provider=e["provider"],model=e["model"],asOf=c["lastSync"],inputTokens=100000,outputTokens=10000,cacheReadTokens=0,cacheWriteTokens=0)))')
printf '%s\n' "$query"
swamp behavior run llm-pricing estimate --input "$query" --json
```

Optional examples for specific models follow. A cache estimate requires a published cache-read rate.

```sh
swamp behavior run llm-pricing lookup --input provider=openai --input model=gpt-6.3-astra --json
swamp behavior run llm-pricing history --input provider=openai --input model=gpt-6.3-astra --json
swamp behavior run llm-pricing estimate --input '{"provider":"openai","model":"gpt-6.3-astra","inputTokens":100000,"outputTokens":10000,"cacheReadTokens":500000,"cacheWriteTokens":0}' --json
swamp behavior run llm-pricing compare --input '{"targets":[{"provider":"openai","model":"gpt-6.3-astra"},{"provider":"google","model":"gemini-4-neon"}],"inputTokens":12000,"outputTokens":2000}' --json
```

Read the named report in `dataArtifacts`. A fresh sync with no changes to mirror
returns an empty list. Use `status` to read the current summary. A successful lookup can
return `match: null`. An unavailable estimate has a reason and a null cost.
Compare holds counts fixed across models. Tokenisation and quality can differ.

## Pricing contract

- All rates are USD per million tokens. Supply disjoint counts. Input excludes
  cache reads and writes. Subtract cached input once when normalising inclusive
  provider totals. Output includes reasoning already charged as output.
- `cacheWriteTokens` is short-lived writes only. `cacheWrite1hTokens` is
  additional one-hour writes. Unsplit writes use the short rate and a warning.
  Supply `additionalReasoningTokens` only for separately charged reasoning.
  Without a separate rate these tokens use the output rate with an explicit
  qualification. A missing rate for a positive cache bucket prevents pricing.
- For one request, set `contextTokens` to the provider's context size.
  Rates change above the listed threshold. Leave it out for session totals.
  Qualified estimates report assumptions about base rates or missing cache data.
- Scope covers text tokens only. Tool fees, storage, images, taxes, batch
  discounts, contractual pricing and subscriptions are outside these estimates.
- Use provider and model IDs. Provider aliases are `claude`, `codex`
  and `gemini`. The reader recognises provider prefixes, dotted Claude versions,
  Google's `models/` prefix and Gemini effort suffixes when no exact ID exists.
  An exact primary model wins, followed by provider-scoped match rules from
  genai-prices. These include aliases, prefixes, suffixes, substrings, logical
  combinations and bounded date patterns. Ambiguous matches return no rate.
  Gateway-only Gemma listings use `openrouter` and the full `google/gemma-…` ID.
  Request-priced and all-zero gateway rows are excluded.

## Sync and review

[genai-prices](https://github.com/pydantic/genai-prices) is primary.
[OpenRouter](https://openrouter.ai/api/v1/models) fills missing models at
gateway list rates. Source and effective date, when supplied, travel with the
price. The newest applicable dated rate wins. Rates marked variable, variants
and models without text input and output rates are skipped. Only fixed public
URLs are fetched. No usage or project data is sent.

Refresh is due after 24 hours. Use `sync --input force=true` to check sooner.
A primary download failure leaves the last catalogue in place. An OpenRouter
outage retains previous gateway prices with their old confirmation times.
Check `fallbackError` in `status`. The stale warning starts after 26 hours.
Writers lock the catalogue and replace the local file atomically.

If more than 25% of a provider's listed models disappear, the error identifies
the affected keys. Compare them with the provider's updated list. Once verified,
pass exactly those keys to sync, for example
`--input '{"confirmedDelistings":["openai/retired-example"]}'`.
The comparison is order independent. A different set is blocked and `force`
does not waive the check. Delisted models retain their history.

A rate movement over 50%, loss of a known rate, source switch or tier boundary
change keeps the previous price active. Inspect `history` to compare the
proposal with prior versions. To approve one proposal use
`swamp behavior run llm-pricing accept --input provider=PROVIDER --input model=MODEL --input id=PENDING_UUID --json`.
A changed proposal gets a different ID. The same proposal retains its first
observation time. Acceptance applies from that observation and records the
separate approval timestamp, so historical estimates in the hold window can change. Leave a proposal pending to keep using
the current price. If the upstream reverts, the next refresh clears the hold.

## Read from other tools

The default `.swamp/llm-pricing/catalogue.json` resolves against the selected
Swamp repository, including when using `--repo-dir`. Configured relative
directories use the same root. After sync or acceptance the `price-catalogue`
Swamp resource also contains the full versioned JSON in `catalogueJson`.
A worker with access to the same Swamp datastore can read this resource and
rebuild its local copy on sync. Keep a single scheduled writer per catalogue. Preserve
this file across upgrades and backups. `entries` is indexed by provider/model.
Each entry retains accepted versions in observation order, a confirmation time,
listing status and any pending proposal. Swamp reports contain invocation
results without duplicating the whole catalogue.

`lookup`, `estimate` and `compare` accept an optional `asOf` UTC ISO timestamp.
They use the accepted rates effective at that time. Calls before tracking
began have no historical match. Use the timestamp returned by the first sync
or later for a historical estimate. At each observation, listed matches take
priority over delisted ones. A delisted exact name can resolve to an active
family alias until relisting. With no active match the last known rate carries
a warning. On upgrade, earlier snapshots only establish delisting at the last sync.

The source reader `extensions/behaviors/_lib/pricing.ts` (installed under `models/_lib/pricing.ts`) also allows explicitly labelled
retrospective estimates using the initial snapshot. A price never applies
before its published effective date.

A dashboard can read one snapshot per request. Pass its absolute path to
SDLC Telemetry with `--pricing-catalogue`. The dashboard's copy of the
reader works independently of this repository and has a parity test.

## Run daily

Use a single trusted installation for scheduled sync. The supplied macOS
helper prints a user launch agent. Run it from the configured Swamp repository
with `swamp` on PATH. The job checks hourly and at login. The behaviour skips
network access for fresh catalogues and retries failed syncs on the next tick.

```sh
mkdir -p "$HOME/Library/LaunchAgents"
plist="$HOME/Library/LaunchAgents/com.rogueco.llm-pricing.plist"
python3 - > "$plist" <<'PYTHON'
"""Print a user launch agent for a checked-out pricing repository."""
import plistlib
from pathlib import Path
import shutil
import sys

root = Path.cwd()
swamp = shutil.which("swamp")
if not swamp or not (root / ".swamp.yaml").is_file():
    sys.exit("Run in the configured pricing repository with swamp on PATH")
sys.stdout.buffer.write(plistlib.dumps({
    "Label": "com.rogueco.llm-pricing",
    "ProgramArguments": [swamp, "behavior", "run", "llm-pricing", "sync", "--json", "--no-telemetry"],
    "WorkingDirectory": str(root),
    "RunAtLoad": True,
    "StartInterval": 3600,
    "ProcessType": "Background",
    "StandardOutPath": str(root / ".swamp/pricing.log"),
    "StandardErrorPath": str(root / ".swamp/pricing-errors.log"),
}))
PYTHON
plutil -lint "$plist"
launchctl bootstrap "gui/$(id -u)" "$plist"
launchctl print "gui/$(id -u)/com.rogueco.llm-pricing"
```

To disable the schedule, run `launchctl bootout "gui/$(id -u)" "$plist"` and
move the plist out of LaunchAgents. Other schedulers can run
`swamp behavior run llm-pricing sync --json --no-telemetry` hourly in the same
repository. Use a local disk for the writer. Readers on other machines can
consume a read-only copy of the resulting JSON.

## Compatibility

The manifest declares `behaviors:`. Swamp can unpack the code under `models/` for compatibility. Use the behavior commands shown above.
The checkout also provides the macOS example as `scripts/schedule.py`.

## Development

Run `deno task check`, `deno task lint`, `deno task fmt:check`, `deno task test`
and `swamp extension quality manifest.yaml`. Tests use fixtures without network
access. For live checks run sync, then the read-only examples above.
