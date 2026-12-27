---
name: factory-improve
description: Collect local delivery evidence, replay recurring issues and review advisory checks outside the delivery workflow.
---

# Factory Improvement

Run in a trusted Swamp repository. For a shared portfolio, a separate installation lets scheduled analysis run independently of delivery. Keep the machine-specific configuration and evidence out of source control. Do not modify delivery policies, publish PRs or send review text to a provider from this workflow.

In these examples, `skills/` means the source skill directory. For a registry installation use the enrolled directory, for example `.agents/skills/`. Run `deno task test:improvement` from the source checkout to test the collector.

## Configure

Use Python 3.10+, Git and Swamp. Install the factory-improve workflow, its improvement behavior and this whole skill together. Create factory-improve.json beside .swamp.yaml. Paths may be absolute. A single factory can use "." as its root. For example

```json
{
  "provider": "off",
  "windowDays": 90,
  "collectHours": 24,
  "tickets": 10,
  "analysisDays": 7,
  "minimum": 3,
  "maxProposals": 5,
  "advisoryTickets": 10,
  "analysisUSD": 5,
  "monthlyUSD": 25,
  "projects": [
    {"name": "example", "root": ".", "repos": ["../app"], "turnThreshold": 80}
  ]
}
```

Each project may override the window, cadence, minimum, proposal cap and advisory sample. Share one provider and spend ledger across the portfolio. Project names are public dashboard labels. Each source needs an up-to-date SDLC telemetry database and retained Swamp data. The collector never triggers sync or writes to the target databases.

- **off** uses deterministic templates.
- **apple** uses the available on-device model on a compatible Mac. Compile with `mkdir -p .swamp/factory-improve && swiftc skills/factory-improve/analyse.swift -o .swamp/factory-improve/analyse` using a recent macOS SDK.
- **openai** is opt-in. Supply OPENAI_API_KEY in the process environment through a secure local mechanism. No key belongs in source, the plist, receipts or configuration. Only detector IDs, built-in titles and anonymous counts go into the request. The [pinned model and token rates](https://developers.openai.com/api/docs/models/gpt-5.4-mini) are in advisor.py. Verify pricing before enabling. One bounded request per project analysis, at most 16 KB and 1,200 output tokens, reserves $0.10 before I/O against both caps. Estimated standard usage replaces the reservation when available. Unpriced requests retain the hold. Ledger months are UTC. A failed request is never automatically retried for an identical prompt.

Use a single scheduler for the portfolio. The state lock serialises collection and decisions. Protect the private .swamp/factory-improve directory. Only summary.json is suitable for the local portfolio dashboard. Its path goes in the dashboard's --improvement-report argument.

## Run

```sh
swamp workflow validate @rogueco/factory-improve --json --no-telemetry
swamp workflow run @rogueco/factory-improve --input mode=manual --json --no-telemetry
```

For a user-level macOS schedule, run the following once from the configured repository.

```sh
mkdir -p "$HOME/Library/LaunchAgents"
plist="$HOME/Library/LaunchAgents/com.rogueco.factory-improve.plist"
python3 -B skills/factory-improve/schedule.py > "$plist"
launchctl bootstrap "gui/$(id -u)" "$plist"
```

Inspect with `launchctl print "gui/$(id -u)/com.rogueco.factory-improve"`. Stop with `launchctl bootout "gui/$(id -u)" "$plist"` and move the plist out of LaunchAgents to keep it off after login. Other platforms can call `sh skills/factory-improve/tick.sh` every 30 minutes from the same working directory. Polling reads the completed work item count. Collection runs daily or at the ticket threshold. First use includes available history. Subsequent analyses need new evidence and either the ticket threshold, elapsed interval or a manual request. Identical model inputs reuse a cached selection. No evidence means no model call.

## Interpret evidence

A ticket is one distinct work item within one factory. Repeat reviewers, receipts, attempts and reruns cannot inflate its support. Failed or escalated work can contribute historical evidence. Cancelled and running attempts are excluded. Only completed work advances the ticket counter or counts towards a shadow sample.

A council topic is a heuristic from a finding heading or table row in a revision report. Check the source before drawing conclusions. Missing retained evidence, squash merges, unmatched heads and unavailable repositories cannot establish a clean diff. A verified two-parent merge is compared to its first parent. The replay describes the changed lines that landed, which may already include the correction. Receipt checks examine recorded gate failures. A missing test name can mean a runner failure.

The model selects and combines supported detectors. Generated rules contain data only. The runner never evaluates model-generated scripts, regular expressions or commands. For council-derived test signals the matching changes and related findings must co-occur on independent tickets. Other checks are sourced directly from gate or changed-line evidence. Shared patterns are aggregate comparisons across at least two factories. Each target must qualify locally.

## Owner review

Inspect .swamp/factory-improve/proposals/PROJECT/RULE/ for PR.md, rule.json, fixtures.json and review.json. History hits identify tickets for local inspection. Shadow hits start with later completed deliveries. Distinguish repeated observations from confirmed defects. The dashboard cannot approve, retire or promote a rule.

```sh
tool=skills/factory-improve/improve.py
python3 -B "$tool" decide example missing-formal confirmed --ticket example-12 --reason "Verified against the receipt"
python3 -B "$tool" decide example missing-formal false --ticket example-15 --reason "Exempt lane"
python3 -B "$tool" decide example missing-formal Mandatory --reason "Approved for the verification lane"
python3 -B "$tool" decide example missing-formal Reviewed --reason "Reviewed after rollout"
python3 -B "$tool" decide example missing-formal Retired --reason "Covered by the upstream gate"
```

These are independent examples. Promotion requires at least the advisory sample, one or more hits, all hits confirmed and zero false positives. Use --avoided only with a confirmed, documented estimate in USD. Historical review spend is not a saving. The rule starts Proposed and enters Advisory after replay and fixtures. Mandatory records owner approval. Enforcement requires separate reviewed integration, including scope and removal when retired. No workflow edits, commits or PR publication occur automatically.

Run `python3 -B skills/factory-improve/improve.py check RULE.json SAMPLE.json` on a trusted rule and a fixture's sample object. The input is either a gate result with failedGates or an added array of [path, line] pairs. A match is reported as JSON. Only --enforce with a Mandatory or Reviewed rule yields a failing exit on a match. Keep the live rule status in sync if an approved rule is exported.
