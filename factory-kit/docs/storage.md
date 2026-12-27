# Local storage

Factory Kit uses Swamp's default filesystem datastore. Keep your project
settings in `factory-kit.yaml`. No extra storage extension or database setup
is required.

To inspect an existing controller, run the following from its root.

```sh
swamp datastore status --json
```

## Optional local v3 setup

For a new controller with no records, you can choose a dedicated, empty
directory for a v3 filesystem datastore. Skip this step for an existing factory.

```sh
swamp datastore setup filesystem --path "$HOME/swamp-v3/my-project" --format 3
swamp datastore status --json
```

## Keep each delivery on one controller

Run the ticket on the same host through verification, review and PR
confirmation. Git worktrees, verification evidence, formal check budgets,
simulator reservations and the optional telemetry database are local to that
host. Avoid syncing a live `.swamp` directory or sharing SQLite files over
a network drive.

If doctor detects a team-mode checkout, use an independent local controller
for this walkthrough. The delivery workflow includes signal waits that
require server-side execution in team mode.
