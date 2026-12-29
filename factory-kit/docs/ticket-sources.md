# Launch tickets by key

`factory deliver` takes a ticket file. The ticket launcher takes a key such as
`EX-123` and a JSON brief instead. Use it for:

- tickets in a [rollout](development.md#rollout-coordination), including
  [stacked ones](development.md#stacked-deliveries)
- [restarts](development.md#restarting-after-a-revised-design) with a revised design
- controllers that must check a ticket with their own tracker before it starts

It needs nothing outside the kit. Without a ticket source, the brief is the ticket.

## Launch a ticket

Set `project` on the target to the letters before the dash in its keys.

```yaml
targets:
  - name: service
    project: EX
    kind: backend
    repoPath: ../example-api
    stage5Gates: [{id: suite, kind: test, command: make test}]
```

Write the brief. `goal`, `criteria`, `ticketBrief` and `outOfScope` are required.
It also takes the ticket's `complexity`, `appetite`, `watchOutFor`, `screenshots`,
`coordination` and risk flags.

```json
{
  "goal": "Readers can page through long lists.",
  "criteria": ["Paging: When a list has more than 50 items, the response links to the next page."],
  "ticketBrief": "Add cursor paging to the list endpoint.",
  "outOfScope": "Changing the page size."
}
```

```sh
deno task ticket EX-123 work/brief.json --target service          # print the inputs
deno task ticket EX-123 work/brief.json --target service --check  # check without starting
deno task ticket EX-123 work/brief.json --target service --run    # start, which can spend credits
```

Leave out `--target` when only one target has that project. `--lane` overrides the
default mode. With a pulled extension, set `kit` and replace `deno task ticket` with
the second line:

```sh
kit=.swamp/pulled-extensions/@rogueco/factory-kit/files
deno run --allow-read --allow-write --allow-run=swamp,git,gh,bash "$kit/scripts/ticket.ts"
```

`factory deliver` refuses a ticket that is in the profile's rollout, because only
this launcher claims its place and finds its parent branch.

## Profile settings

All of these are optional.

```yaml
tickets:
  workRoot: work
  instructions: Use synthetic data only.
  source: integrations/example/source.sh
  options: {tracker: example}
targets:
  - name: service
    project: EX
    ticketOptions: {board: api}
```

| Setting | Meaning |
|---|---|
| `tickets.workRoot` | The controller folder for worktrees, `work` by default. Use one to three plain folder names, such as `trees/active`. Folders that the kit or Swamp uses are refused. |
| `tickets.instructions` | Added to the end of every brief |
| `tickets.source` | A Bash script in `integrations/<name>/` that checks each ticket |
| `tickets.options`, `ticketOptions` | Text values for your source and reporter. The target's values win. |

The kit passes the combined options on as `ticketContext` and never reads them.
Swamp saves them with the run, so keep credentials out.

Adding a `tickets` block, even an empty one, moves worktrees into the controller and
records runs under `project.name`. Finish or restart current work first. A run from
before that change cannot be restarted after it.

## What the source covers

Once a source is set, the launcher only accepts targets that have `ticketOptions`,
and `factory deliver` refuses those targets. Use `ticketOptions: {}` if there is
nothing to pass. These two ways to start a delivery do not run the source:

- `factory deliver` for a target without `ticketOptions`
- `swamp workflow run`, for any target

## Write a ticket source

For `--check` and `--run`, in every mode, the launcher runs this from the controller
root:

```sh
bash integrations/example/source.sh verify
```

It sends the ticket to stdin as JSON. `context` holds the combined options.

```json
{"version": 1, "key": "EX-123", "workItem": "ex-123", "target": "service", "lane": "guided", "context": {"tracker": "example", "board": "api"}}
```

Look the ticket up, then print the key you found.

```sh
#!/bin/bash
set -euo pipefail
key=$(jq -r .key)
ticket=$(find_ticket "$key") # your own lookup
[ "$(jq -r .status <<< "$ticket")" = ready ] || { echo "$key is not ready" >&2; exit 1; }
jq '{key}' <<< "$ticket"
```

- Exit with an error to refuse the ticket. The operator sees stderr, so keep
  credentials and raw responses out of it.
- A missing or symlinked script, another key, invalid JSON, more than 64 KB of output
  or more than 60 seconds also stops the launch.
- After a timeout the launcher stops your script, but not programs it started. Give
  slow lookups their own timeout.
- The script runs with your own permissions, including network access. Kit updates do
  not pin it. Review changes to it as you would the profile.
- On Windows, `bash` must be the one from Git for Windows.

## Restart a ticket

A [restart](development.md#restarting-after-a-revised-design) checks the ticket with
the source again. Its options must match the ones the earlier run recorded, in any order.

If that run recorded none, a restart in any mode except Full Delivery uses the current
options and says so, because the owner approves the restart. An unattended Full Delivery
restart stops instead.

## Report progress

A [lifecycle reporter](development.md#lifecycle-reporter) is a script of yours that
runs when a delivery starts and finishes. It needs a source installation.

Keep sources and reporters in `integrations/`. That folder is yours, and sync never
changes it.
