# Swamp Extensions

[![CI](https://github.com/rogueco/swamp-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/rogueco/swamp-extensions/actions/workflows/ci.yml)

Extensions for [Swamp](https://github.com/swamp-club/swamp) under the
`@rogueco` namespace. Released versions are available on the
[Swamp Club registry](https://swamp-club.com).

## Model Extensions

| Extension                                | Description                                                                                                                                                     | Dependencies                     |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| [`@rogueco/vpn-tunnel`](vpn-tunnel/)     | Reach hosts behind an OpenVPN VPN: one named tunnel per profile in an OpenVPN 2.6 container, with port forwards, a SOCKS5 proxy, exec and TCP reachability probes | None (shells out to `docker`)    |
| [`@rogueco/factory-kit`](factory-kit/) | Release candidate. Coordinate ticket design, implementation, independent review and verified delivery. | `@swamp/git`, `@swamp/agent-runner` |
| [`@rogueco/sdlc-telemetry`](sdlc-telemetry/) | Release candidate. Record delivery metrics and review them in the optional [local dashboard](sdlc-telemetry/DASHBOARD.md). | SQLite via Deno |
| [`@rogueco/llm-pricing`](llm-pricing/) | Release candidate. Maintains a daily text-token price catalogue with history, estimates and model comparisons. | Public price feeds for sync only |

For ticket delivery, see the [factory command guide](factory-kit/docs/cli.md).
The dashboard can also [run independently](sdlc-telemetry/DASHBOARD.md).

## Try the delivery tools

Start with [Factory Kit’s first controller](factory-kit/docs/cli.md) on macOS or Linux.
After the registry releases are available, you can try a Guided plan, a replay,
a synthetic price and a first advisory report without an AI account.
For independent use, see [record one run](sdlc-telemetry/README.md) or
[build a pricing catalogue](llm-pricing/README.md). Keep controllers private
and separate from this distribution repository.

## Install

Use a signed-in Swamp CLI with network access. Check `swamp --version`, run `swamp auth login` and verify with `swamp auth whoami`. For a new controller create an empty private directory and run `swamp repo init --tool codex` there. Use `--tool claude` for Claude or `--tool none` for standalone pricing and telemetry.

`swamp repo init` with `--tool codex` or `--tool claude` also reinstalls Swamp's own skills in
your home folder, under `~/.agents/skills` or `~/.claude/skills`. It overwrites `swamp` and
`swamp-getting-started`, and removes older `swamp-*` skills that they replace. If you edited
any of those files, copy them first. Other skills are left alone.

```sh
swamp extension pull @rogueco/vpn-tunnel
swamp extension pull @rogueco/factory-kit
swamp extension pull @rogueco/sdlc-telemetry
swamp extension pull @rogueco/llm-pricing
```

To let swamp auto-resolve `@rogueco/*` extensions on first use without an
explicit `pull`:

```sh
swamp extension trust add @rogueco
```

## Layout

Each extension has its own directory with a manifest, source, tests, documentation
and licence. Factory Kit and SDLC Telemetry use `extensions/behaviors/`. Their
release checks create disposable Swamp repositories to build the packages.

## Development

From an extension folder:

```sh
deno task check
deno task lint
deno task fmt:check
deno task test
```

Then run the package checks from the same folder.

```sh
python3 -I ../.github/check-extension.py
```

Sign in to Swamp first. This builds the package, compares it with its reviewed file list, scans it
and tests the extracted contents. A new file fails until its line is added to
[the list](.github/PRIVACY.md#adding-a-file).

## Releasing

1. Bump `version` in the extension's `manifest.yaml` and merge to `main`.
2. When CI passes, the [publish workflow](.github/workflows/publish.yml) builds and checks every version
   that is not in the registry yet. Approve the `publish` deployment to release those exact packages on
   the `rc` channel. Only the newest commit on `main` can be released.
3. To make a release stable, run the publish workflow by hand with the `stable` channel and
   `dry_run` off. This checks and promotes the published `rc` version without uploading it again.

Release through this workflow only. See [the release checks](.github/PRIVACY.md#protected-validation-and-release).

## Licensing

Each extension carries its own `LICENSE` or `LICENSE.md`. Repository tooling
and documentation outside the extension folders are under the root
[LICENSE](LICENSE).
