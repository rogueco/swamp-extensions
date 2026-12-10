# Swamp Extensions

[![CI](https://github.com/rogueco/swamp-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/rogueco/swamp-extensions/actions/workflows/ci.yml)

Extensions for [swamp](https://github.com/swamp-club/swamp), published to the
[Swamp Club registry](https://swamp-club.com) under `@rogueco`.

## Model Extensions

| Extension                                | Description                                                                                                                                                     | Dependencies                     |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| [`@rogueco/vpn-tunnel`](vpn-tunnel/)     | Reach hosts behind an OpenVPN VPN: one named tunnel per profile in an OpenVPN 2.6 container, with port forwards, a SOCKS5 proxy, exec and TCP reachability probes | None (shells out to `docker`)    |

## Install

```sh
swamp extension pull @rogueco/vpn-tunnel
```

To let swamp auto-resolve `@rogueco/*` extensions on first use without an
explicit `pull`:

```sh
swamp extension trust add @rogueco
```

## Layout

Each extension lives in its own folder, and each folder is a self-contained
swamp repository:

```
<extension>/
  .swamp.yaml           swamp repo marker
  manifest.yaml         name, version, description, files to publish
  deno.json, deno.lock  strict type checking and the check/lint/fmt/test tasks
  README.md             usage, published with the extension
  LICENSE.md            the extension's own licence
  RELEASE_NOTES.md      newest version first
  extensions/models/    model source, `_lib/` helpers and `_test.ts` files
```

## Development

From an extension folder:

```sh
deno task check
deno task lint
deno task fmt:check
deno task test
swamp extension quality manifest.yaml
swamp extension push manifest.yaml --dry-run
```

CI runs the same four Deno tasks for every extension on each pull request and
push to `main`, plus `swamp extension quality` when a `SWAMP_API_KEY` secret is
configured.

## Licensing

Every extension carries its own `LICENSE.md`. Repository tooling and
documentation outside the extension folders are under the root
[LICENSE](LICENSE).
