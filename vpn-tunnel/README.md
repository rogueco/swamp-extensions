# @rogueco/vpn-tunnel

Reach hosts behind an OpenVPN VPN from swamp without touching the host's own VPN
client. Each model instance is one named tunnel for one VPN profile. It runs
OpenVPN 2.6 (OpenSSL 3) in its own Docker container on its own Docker network.
You use it three ways:

- **Port forwards**: a local port on the Docker host goes to `host:port` behind
  the VPN. Bound to `127.0.0.1` by default; set `bindAddress` (for example a
  Tailscale address) to share a forward with other machines.
- **SOCKS5 proxy** that egresses through the tunnel.
- **exec**: run a command inside the tunnel's network, either in the tunnel
  container or in a throwaway container from any image (a SQL client, say).

The profile (`.ovpn` contents) and any username/password come from a swamp vault
at run time. They are delivered into the container over `docker exec` stdin,
into a `0700` tmpfs. They never appear in command arguments, container
environment, labels, logs, or the data this extension writes.

## Requirements

- Docker with Linux containers (Docker Desktop on Windows/macOS, or Docker
  Engine on Linux). The container needs `NET_ADMIN` and `/dev/net/tun`.
- Network access on first use, to build the image (Alpine 3.22 pinned by digest,
  OpenVPN 2.6 from Alpine, microsocks 1.0.4 built from a checksum-verified
  release tarball).

The extension runs the `docker` CLI on the machine where swamp runs. Every
argument is built from validated configuration (IPv4 addresses, hostnames,
ports, Docker names). Secrets are written to `docker exec` stdin, or passed to
`exec` commands as `-e NAME` with the value in the child's environment, never as
arguments.

## Install

```sh
swamp extension pull @rogueco/vpn-tunnel
```

## Set up

Store the profile in a vault. Pipe it on stdin so it stays out of the process
list:

```sh
cat my-profile.ovpn | swamp vault put default my-vpn-profile
# only if the profile uses auth-user-pass:
printf '%s' "$VPN_USER" | swamp vault put default my-vpn-user
printf '%s' "$VPN_PASS" | swamp vault put default my-vpn-pass
```

Create a definition (`swamp behavior create @rogueco/vpn-tunnel office-vpn`) and
set its global arguments:

```yaml
globalArguments:
  profile: ${{ vault.get(default, my-vpn-profile) }}
  # username: ${{ vault.get(default, my-vpn-user) }}
  # password: ${{ vault.get(default, my-vpn-pass) }}
  forwards:
    - name: db
      localPort: 14330
      remoteHost: 192.0.2.25
      remotePort: 1433
  socks:
    port: 11080
  targets:
    - name: db
      host: 192.0.2.25
      port: 1433
```

## Methods

| Method   | What it does                                                                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ensure` | Brings the tunnel up, or reuses it when it is already connected with the same configuration. Before reusing it, probes `targets`: when none connects or refuses, the tunnel passes no traffic and is recreated. Changing the configuration recreates the container. Writes the `tunnel` resource: pushed routes, VPN address, endpoints.          |
| `status` | Tunnel state (from OpenVPN's management interface) plus TCP probes of `targets` from inside the tunnel. ICMP is not used. Writes the `status` resource.                                                                        |
| `exec`   | Runs `command` (argv form) inside the tunnel's network. Without `image`, commands run as `nobody` inside the tunnel container so `/run/vpn` secrets stay unreadable. With `image`, it runs in a throwaway container that shares the tunnel's network. `env` values may come from a vault and are passed by name, never on the command line. A command still running after `timeoutSeconds` is stopped inside Docker too, and the record sets `timedOut`. |
| `down`   | Removes the container and its network. Idempotent, and it only removes Docker objects labelled as belonging to this definition.                                                                                                |

```sh
swamp behavior run office-vpn ensure
swamp behavior run office-vpn status
swamp behavior run office-vpn exec --input-file exec.json   # {"command": ["nc", "-zv", "192.0.2.25", "1433"]}
swamp behavior run office-vpn down
```

Read results from other models and workflows with CEL, for example
`data.latest("office-vpn", "tunnel").attributes.routes` or
`data.latest("office-vpn", "status").attributes.reachable`.

## Profile cleanup

Before use, the profile is rewritten for a headless container:

- Adds `nobind`, `reneg-sec 0`, `verb 3`,
  `data-ciphers AES-256-GCM:AES-128-GCM:CHACHA20-POLY1305:AES-256-CBC`,
  `data-ciphers-fallback AES-256-CBC`, and `persist-remote-ip` (so a reconnect
  does not depend on DNS that only works inside the tunnel).
- Adds `remote-cert-tls server` unless `remoteCertTls: false` (which also strips
  any `remote-cert-tls server` already present in the profile).
- Refuses a profile with more than one `<cert>`, `<key>`, or `<pkcs12>` block,
  inline `<auth-user-pass>` blocks, or passphrase-encrypted `<key>` blocks.
- Drops `ca`/`cert`/`key`/`tls-auth` file references when the matching inline
  block exists, and refuses ones that point at files it cannot see. A
  `tls-auth file 1` direction becomes `key-direction 1`.
- Drops desktop-only and script directives (`up`, `down`, `script-security`,
  `management`, `setenv`, `config`, `block-outside-dns`, `route-method`, `log`,
  …), including inside `<connection>` blocks. The container supplies its own
  hooks.
- Directives are matched on their whole name. `key` never matches
  `key-direction`, which would silently break `tls-auth`.

`tlsCompat` handles servers OpenSSL 3 rejects: `legacy-provider` loads the
OpenSSL legacy provider, and `seclevel0` sets `tls-cipher DEFAULT:@SECLEVEL=0`.
Leave it at `default` unless the handshake fails.

## Safety rails

- **Route overlap.** The tunnel's Docker network gets its own subnet. By default
  this is a `/28` inside the RFC 2544 benchmarking range, derived from the
  definition name; set `network.subnet` to choose one. If the server pushes a
  route, or a tunnel subnet, that overlaps it, OpenVPN's `--up` hook refuses
  before any route is installed, and `ensure` fails with the conflicting
  network. Docker's own default bridge is not used, so a VPN that pushes the
  same range as that bridge still works. For full-tunnel VPNs that push
  `0.0.0.0/0` or `0.0.0.0/1`, pass
  `extraDirectives: ["pull-filter ignore redirect-gateway"]` (or use a
  split-tunnel profile).
- **One session per certificate per server.** Two OpenVPN sessions with the
  same client certificate on the same server usually kick each other off.
  `ensure` refuses to start a second tunnel whose certificate is already
  connected to the same `remote` endpoints by another tunnel container. One
  certificate may connect to different servers at once. A server reached under
  two different names or addresses is not recognised as the same server. It
  cannot see a desktop VPN client, so disconnect the profile there first.
- **Ownership.** `ensure`, `status`, `exec` and `down` refuse to touch
  containers or networks that are not labelled with this definition's name and
  ID. A definition with the same name in another repository on the same machine
  therefore gets an error instead of touching your tunnel; give one of them a
  different `containerName` (and `network.subnet`) to run both.
- **Credential changes.** Rotating the VPN or SOCKS credentials in the vault
  recreates the tunnel on the next `ensure`. The hash used to notice the change
  is kept only in the container's root-only tmpfs, never in a Docker label or
  in resource data, where a weak password could be guessed from it.

## Records

`tunnel`, `status` and `exec` resources hold no secrets: names, subnets, pushed
routes, local endpoints, probe results and command output. Command output is
whatever your command prints, so do not print secrets from `exec` commands.

## Limits

- Only the `container` driver exists. Driving a host-installed OpenVPN through
  its management interface is not implemented.
- IPv4 only for forwards, probes and the overlap check.
- SOCKS credentials, when set, are microsocks arguments. They are visible to
  `docker top` on the host, and through `/proc` to commands `exec` runs in the
  tunnel container. Bind the proxy to `127.0.0.1` unless you need otherwise.
- When an in-container `exec` (without `image`) times out, cleanup stops every
  `nobody` process inside the tunnel container (`status` probes run as `root`,
  and swamp serialises mutating methods per definition).
