# Using the factory command

The command is optional. It uses the same delivery launcher, permissions,
ticket schema and approval rules as the [first-ticket guide](first-ticket.md).
It needs macOS or Linux. On Windows use the [scripts directly](first-ticket.md#windows-controllers).
You need a trusted Swamp controller, a separate application checkout, Git,
Deno 2.9 and Python 3.10+ on macOS or Linux. Use a current Swamp CLI
with behavior support. Tested with `20261201.011512.0`. Sign in with `swamp auth login` and verify with `swamp auth whoami`. Check `swamp --version`,
`git --version`, `python3 --version` and `deno --version`. Add
`$HOME/.swamp/deno` to PATH if you use Swamp’s bundled Deno.
Installation and first dependency downloads require network access. You can
plan and run the synthetic demo without GitHub, Betterleaks or AI accounts.

## First controller

In a new empty private folder, initialise Swamp and pull the release. For an
existing controller with the kit installed, start at the skills variable.
Set `tool=claude` instead of `tool=codex` for Claude. Keep the same shell for this walkthrough. For future shells add the PATH export to `~/.zshrc` or `~/.bashrc` as appropriate.

`swamp repo init` with `--tool codex` or `--tool claude` also reinstalls Swamp's own skills in
your home folder, under `~/.agents/skills` or `~/.claude/skills`. It overwrites `swamp` and
`swamp-getting-started`, and removes older `swamp-*` skills that they replace. If you edited
any of those files, copy them first. Other skills are left alone.

```sh
tool=codex
case "$tool" in
  codex) skills=.agents/skills ;;
  claude) skills=.claude/skills ;;
esac
swamp repo init --tool "$tool"
swamp extension pull @rogueco/factory-kit
mkdir -p "$HOME/.local/bin"
test ! -e "$HOME/.local/bin/factory" && install -m 700 "$skills/setup-factory/factory.py" "$HOME/.local/bin/factory"
export PATH="$HOME/.local/bin:$HOME/.swamp/deno:$PATH"
command -v factory
cmp "$skills/setup-factory/factory.py" "$HOME/.local/bin/factory" && "$HOME/.local/bin/factory" init
```

Confirm the command points to the installed file before continuing. If the comparison fails, review both versions and follow the upgrade steps. The install command preserves an existing
executable. Review and replace that copy deliberately when upgrading. For
subsequent empty controller directories `factory init --tool codex` runs repo
initialisation and pulls the kit. Review the installation and run plain `factory init` to register it. If the pull fails, finish the pull before
running plain `factory init`. Source installations use `skills` and `scripts`
at the controller root.

Register only directories whose code and future updates you trust. Registration
records the controller path and hashes the installed kit and enrolled skills
locally. After a code or skill update, review it before running `factory init`
again. Registration verifies changes since registration, not publisher identity. Keep the controller outside public source repositories.
Per-user settings live in `~/Library/Application Support/FactoryKit/cli` on
macOS or `$XDG_CONFIG_HOME/factory-kit/cli` on Linux (default `~/.config`).
The controller owns its profile, tickets, checks and evidence.

## Try the combined demo

From this registered controller, review the two companion releases after pulling.
The pricing extension is optional for the offline example.

```sh
swamp extension pull @rogueco/sdlc-telemetry
swamp extension pull @rogueco/llm-pricing
factory demo --check
factory demo
```

Expect a Guided plan for `first-help`, a synthetic run with three replay events,
USD 1.40 estimated, one completed ticket and zero proposals. The demo uses the
bundled pricing reader and a fabricated rate of USD 8 per million input tokens,
40 per million output and 0.40 per million cache reads. It neither downloads
live rates nor records an invoice. The advisory report uses synthetic observations
and requires at least three distinct tickets for recurring evidence.
Open http://127.0.0.1:4193/ with user `factory` and the temporary password from
the named file. Open the ticket in Recent Runs, then Cost & Efficiency and
Improvement. Stop with Ctrl-C to discard the demo. Use `--port 4194` if busy.
Sync is disabled in the demo. No sample is added to your controller.

## First local plan

Use an existing checkout at `../my-app`. Choose Guided in the wizard,
confirm the detected suite or supply the actual test command and save the profile.

```sh
factory discover ../my-app
factory discover ../my-app --guided
mkdir -p tickets
kit=.swamp/pulled-extensions/@rogueco/factory-kit/files
test -e tickets/FIRST-HELP.yaml || cp "$kit/docs/first-ticket.yaml" tickets/FIRST-HELP.yaml
factory doctor --local FIRST-HELP
factory plan FIRST-HELP
```

Expect JSON with `workItem: first-help`, `lane: guided` and your test command.
A local plan creates no run history. Use unique work items across all targets in
one controller, including separate project prefixes. Keep distinct controllers
for unrelated projects. A local check validates the plan and source directory.

## Connect the three extensions without paid calls

This optional exercise writes one synthetic run and a catalogue to the **disposable private controller** you just registered. Start this guide in a throwaway controller and use its example profile. If you started in a real controller, repeat the first-controller and local-plan steps in a separate throwaway folder first. The synthetic record stays in its database. Skip it in production. Sync downloads public rates. The sample chooses a listed model, supplies synthetic usage and records a current timestamp for both the estimate and the replay. It makes no AI requests. Run once after saving the local profile above. Skip the first two pulls if the demo installed both releases.

```sh
swamp extension pull @rogueco/sdlc-telemetry
swamp extension pull @rogueco/llm-pricing
swamp behavior create @rogueco/sdlc-telemetry/collector metrics
swamp behavior create @rogueco/llm-pricing llm-pricing
swamp behavior run llm-pricing sync --json
query=$(python3 -I "$skills/setup-factory/sample.py" --estimate)
swamp behavior run llm-pricing estimate --input "$query" --json
sample=$(python3 -I "$skills/setup-factory/sample.py" "$query")
swamp behavior run metrics finalize_run --input "$sample" --json
swamp behavior run metrics get_replay --input runId=example-1 --json
factory improvement enable --name example
factory improvement run
```

Check the replay for ten checks and one lead call. Inspect `.swamp/factory-improve/summary.json` for one completed ticket and zero proposals. Improvement looks back 90 days and needs at least three tickets for a recurring finding. Zero tickets can mean records are too old or in another controller.

Enable validates the workflow and writes an offline policy to
`.swamp/factory-improve/config.json`. It preserves existing controller policy.
The manual run analyses local evidence and writes an advisory summary to
`.swamp/factory-improve/summary.json`. No check is promoted automatically.
To automate it, schedule `factory improvement tick` from that same directory
every 30 minutes using your scheduler with the correct user and PATH.
A tick checks whether collection is due (daily or ten completed tickets)
and skips when idle. Enabling does not install a background job.
`factory improvement disable` removes this CLI policy and retains the evidence.
Remove any scheduler entry you created separately. For example, adapt this user crontab entry with the absolute controller folder and your executable paths. The legacy source scheduler uses a different configuration.

```cron
*/30 * * * * cd /path/to/private-controller && PATH="$HOME/.local/bin:$HOME/.swamp/deno:/usr/local/bin:/usr/bin:/bin" factory improvement tick
```


## View the result

The first add installs reviewed dashboard code in private user storage. Register each controller under a unique lowercase ID. Start last because the server stays in the foreground.

```sh
factory dashboard add example
factory dashboard list
factory dashboard start
```

Open http://127.0.0.1:4191/ as `factory` with the temporary password in the file named by the server. Open example-1 in Recent Runs and compare the API estimate in Cost & Efficiency against the estimate above. The collector already wrote the run. Sync imports separate Swamp workflow history. Stop with Ctrl-C before continuing.

Use `--port 4195` if the default port is occupied. The server runs in the
foreground. Add `--auto-sync` to refresh periodically. Only register trusted
controllers because sync invokes Swamp and Git. To add another controller,
register the new trusted controller with `factory init` there, then run `factory dashboard add another --controller ../another-factory`. Restart
after changes. `factory dashboard remove another` removes its registration
and preserves its database. To adopt new server code after reviewing an
updated telemetry installation, run `factory dashboard update` there and restart.

The optional `--pricing-catalogue PATH` and `--improvement-report PATH` flags
on start accept a local pricing catalogue and an improvement summary. Generate
the catalogue separately with `@rogueco/llm-pricing`. Keep paths private.
The dashboard needs neither pricing nor a shared datastore.

## First delivery

**Charges can start before approval.** The `maxBudgetUsd` field is advisory,
including in design-only mode. Set spending controls with your provider.
The small Guided example defaults to Claude, Codex and Antigravity (`agy`).
Install and authenticate those CLIs, GitHub CLI (`gh`) and configure the Git
remote before delivery. A design-only ticket uses the lead provider and cannot
implement or publish. The full doctor checks local prerequisites. Confirm
account access separately. Install the scanner from the reviewed release.

```sh
python3 -I "$skills/setup-factory/betterleaks.py" --install
factory doctor --delivery FIRST-HELP
```

Discovery inventories the application without running package scripts.
Guided setup asks before creating a profile. Review your real CI commands.
For an existing profile, compare the inventory and edit only the relevant
target. Doctor uses `ticket.yaml` or the bundled example for a setup check.

Create a real ticket following the [example](first-ticket.yaml). An ID such as
`APP-12` selects `tickets/APP-12.yaml` and requires `workItem: app-12`.
You can also give an explicit YAML file path. With multiple targets select
one with `--target NAME`.

```sh
factory doctor APP-12
factory plan APP-12
```

Review the plan, manual checks, permissions and budget. Only after authorisation
run `factory deliver APP-12 --confirm-spend`. This can spend model credits. Full Delivery can
publish a verified branch and draft PR. Guided delivery waits for design
approval and manual publication. Follow the [decision and publication
steps](first-ticket.md#review-a-waiting-design).
Rollout tickets and targets with a ticket source use [the ticket launcher](ticket-sources.md).

## Upgrade or recover

Wait for deliveries to finish. Stop the dashboard and back up the private
controller, registrations, catalogue and launcher. Pull the desired releases,
review the installed files and compare the command with `factory --version`.
From a reviewed controller using the skills variable above, deliberately replace the user command with
`install -m 700 "$skills/setup-factory/factory.py" "$HOME/.local/bin/factory"`.
Run `factory init` in each changed controller, repeat the local check, then
run `factory dashboard update` in the telemetry controller and restart.
A changed or unavailable controller is skipped with its name in the terminal.
Restore its reviewed backup or re-register the reviewed version. Registry
in Portfolio reports the manifest version only. File drift checks there
require a source installation lock. The launcher independently verifies
registered kit files at startup.


For an interrupted local launch, check the active reservations and Swamp history before using the [recovery procedure](development.md#recover-a-local-reservation). Do not restart a live run.
