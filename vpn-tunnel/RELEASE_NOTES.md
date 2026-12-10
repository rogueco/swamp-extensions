## 2026.12.10.1

**Added:** First release. One model instance is one named OpenVPN tunnel,
run as an OpenVPN 2.6 (OpenSSL 3) Docker container on its own Docker network.

- `ensure` brings the tunnel up or reuses it when it is already connected with
  the same configuration, recreating it first when none of the declared
  targets connects or refuses; `status` reports OpenVPN's state and probes
  declared host:port targets over TCP; `exec` runs a command inside the
  tunnel's network; `down` removes the container and network.
- Port forwards (bound to `127.0.0.1` by default) and an optional SOCKS5 proxy.
- Profile cleanup for headless use: drops host scripts and `iproute`, and
  refuses profiles with more than one `<cert>` or `<key>` block.
- Refuses pushed routes that overlap the tunnel's Docker network before any
  route is installed, and a second session with the same client certificate
  on the same server.
- Profile and credentials come from a vault and reach the container only over
  `docker exec` stdin, into a tmpfs.
- `exec` stops a timed-out command inside Docker as well (the tunnel
  container's `nobody` processes, or the throwaway container) and records
  `timedOut`.
- Containers and networks are labelled with the definition's ID, so a
  same-named definition in another repository cannot take over a tunnel.
- Credential changes are detected without putting a credentials hash in Docker
  labels or resource data.
