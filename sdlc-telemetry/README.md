# @rogueco/sdlc-telemetry

Tested with Swamp `20261201.011512.0` on macOS. Check `swamp --version`,
run `swamp auth login` and confirm with `swamp auth whoami` before pulling.
Use a private controller. Earlier CLI versions have not been verified.
For standalone use, after signing in, create an empty private directory,
change into it and run `swamp repo init --tool none`. Skip initialization
inside an existing controller. If you plan to add Factory Kit, follow its
controller setup with Codex or Claude first.

Collect delivery timings, agent costs, review outcomes and owner interventions in Swamp. The registry package includes the collector and the optional [local dashboard](DASHBOARD.md). Factory Kit is optional.

Use an authenticated, current Swamp CLI with behavior support. The standalone
dashboard requires Deno 2.9. For a sample with synthetic token usage, a priced
replay and offline advice, see `factory demo` in Factory Kit’s CLI guide.
The short collector example below records checks only and has no model cost.

## Record a local run

From an initialized Swamp controller with a private datastore, install the extension once and create a collector. Run commands from the controller root.

```sh
swamp extension pull @rogueco/sdlc-telemetry
swamp behavior create @rogueco/sdlc-telemetry/collector metrics
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
sample='{"runId":"sample-1","path":{"project":"example","workItem":"example-1","driver":"local","useCouncil":false},"status":"done","startedAt":"@NOW@","finishedAt":"@NOW@","stages":[{"stage":"verify","startedAt":"@NOW@","finishedAt":"@NOW@","checksRun":10,"checksPassed":true}]}'
swamp behavior run metrics finalize_run --input "$(printf '%s' "$sample" | sed "s/@NOW@/$now/g")"
swamp behavior run metrics query_summary
swamp behavior run metrics get_replay --input runId=sample-1
```

Use a new run ID per delivery. The optional `record_stage` method writes an individual stage resource with its run ID. Supply the complete stages array to `finalize_run`. It does not assemble prior stage records. A missing price stays unknown.

## Data and retention

The collector writes full records to Swamp resources and stores finalized runs in SQLite at `.swamp/sdlc-telemetry.sqlite` by default. New database files use owner-only permissions on POSIX. Review existing files and backups separately. Relative paths use the selected Swamp controller, including with `--repo-dir`. Choose an absolute `sqlitePath` for a different private location. Keep SQLite, its sidecars, Swamp data and backups out of version control. The controller's datastore may be shared even with webhook export off. Never put secrets or personal records in intervention summaries.

Stage and run resources have infinite lifetimes with a one-year garbage collection setting. Query and replay resources have a one-day lifetime with seven-day garbage collection. SQLite has no automatic expiry. Apply a local retention policy to both stores. To retire a collector, stop writers and dashboard processes, retain any required backup securely, remove its dedicated database and sidecars, then remove corresponding resources and backup copies under the controller's retention rules. Deleting SQLite alone leaves Swamp records intact.

## Optional webhook

With no endpoint the collector makes no webhook request. Configure global arguments through your Swamp definition. Replace the vault and entry names with your own.

```yaml
globalArguments:
  endpointUrl: ${{ vault.get("team", "metrics-url") }}
  apiKey: ${{ vault.get("team", "metrics-key") }}
  exportScope: metrics
  format: generic
```

Use HTTPS without embedded user credentials or fragments. The optional key is sent as a bearer header. Redirects are rejected. Failures retain a fixed error code and, when available, HTTP status.

- **metrics** is the default even for previously configured endpoints. The generic payload has schema version 1, kind `sdlc.run.metrics`, status, active agent and owner wait milliseconds, intervention and call counts, known USD cost and unknown-cost call count.
- **full** explicitly authorizes transmission of identifiers, project and ticket metadata, run times, branch and PR links, stages, provider and model usage, role findings and owner questions and answers. The generic format sends the complete rollup. The hub-compatible format also requires full consent and includes identifiers, usage and intervention summaries. Existing hub exports will report `full-consent-required` until authorized. Check access and retention at the destination first.

Only `generic` and `hub-compat` are supported. OTLP ingestion requires a separate adapter.
