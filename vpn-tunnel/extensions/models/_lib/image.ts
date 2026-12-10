/**
 * The tunnel container image: Alpine with OpenVPN 2.6 (OpenSSL 3), socat for
 * port forwards, microsocks for the SOCKS proxy (built from a pinned,
 * checksum-verified release), and the hook scripts below.
 *
 * The image holds no profile or credentials. They are delivered at run time
 * into a tmpfs (`/run/vpn`) over `docker exec` stdin.
 *
 * The scripts deliberately contain no `${`, backticks or backslashes, so they
 * survive being stored in TypeScript template literals unchanged.
 */

/** Directory inside the container that holds the profile and runtime state (tmpfs, mode 0700). */
export const RUN_DIR = "/run/vpn";

/** Where the username/password file is written inside the container. */
export const AUTH_FILE = `${RUN_DIR}/auth`;

const ALPINE =
  "alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f";
const MICROSOCKS_URL =
  "https://github.com/rofl0r/microsocks/archive/refs/tags/v1.0.4.tar.gz";
const MICROSOCKS_SHA256 =
  "130127a87f55870f18fbe47a64d9b9533020e2900802d36a0f6fd2b074313deb";

const DOCKERFILE = `FROM ${ALPINE} AS build
RUN apk add --no-cache build-base
RUN wget -q -O /tmp/microsocks.tgz ${MICROSOCKS_URL} && echo "${MICROSOCKS_SHA256}  /tmp/microsocks.tgz" | sha256sum -c - && tar xzf /tmp/microsocks.tgz -C /tmp && make -C /tmp/microsocks-1.0.4 && install -m 755 /tmp/microsocks-1.0.4/microsocks /usr/local/bin/microsocks

FROM ${ALPINE}
RUN apk add --no-cache openvpn socat iproute2 netcat-openbsd
COPY --from=build /usr/local/bin/microsocks /usr/local/bin/microsocks
COPY vpn-entrypoint vpn-up vpn-route-up vpn-down vpn-state vpn-probe vpn-kill-exec /usr/local/bin/
RUN chmod 755 /usr/local/bin/vpn-entrypoint /usr/local/bin/vpn-up /usr/local/bin/vpn-route-up /usr/local/bin/vpn-down /usr/local/bin/vpn-state /usr/local/bin/vpn-probe /usr/local/bin/vpn-kill-exec
LABEL org.opencontainers.image.title="swamp vpn-tunnel"
ENTRYPOINT ["/usr/local/bin/vpn-entrypoint"]
`;

const ENTRYPOINT = `#!/bin/sh
# Entrypoint: wait for the profile in the tmpfs, start forwarders, run OpenVPN.
set -f
RUN=/run/vpn
echo "vpn-tunnel: waiting for profile"
while [ ! -f "$RUN/ready" ]; do sleep 0.5; done
echo "vpn-tunnel: profile received"

# VPN_FORWARDS: space-separated "containerPort,remoteHost,remotePort" entries.
for spec in $VPN_FORWARDS; do
  cport=$(echo "$spec" | cut -d, -f1)
  host=$(echo "$spec" | cut -d, -f2)
  rport=$(echo "$spec" | cut -d, -f3)
  socat "TCP-LISTEN:$cport,fork,reuseaddr" "TCP:$host:$rport" &
  echo "vpn-tunnel: forward container port $cport to $host:$rport"
done

if [ -n "$VPN_SOCKS_PORT" ]; then
  if [ -f "$RUN/socks" ]; then
    su=$(sed -n 1p "$RUN/socks")
    sp=$(sed -n 2p "$RUN/socks")
    rm -f "$RUN/socks"
    microsocks -i 0.0.0.0 -p "$VPN_SOCKS_PORT" -u "$su" -P "$sp" >/dev/null 2>&1 &
  else
    microsocks -i 0.0.0.0 -p "$VPN_SOCKS_PORT" >/dev/null 2>&1 &
  fi
  echo "vpn-tunnel: socks proxy on container port $VPN_SOCKS_PORT"
fi

# OpenVPN gives hook scripts only its own environment, so pass our settings in.
# Place --setenv after --config so nothing in the profile can override them.
set --
for name in VPN_DOCKER_SUBNET VPN_DNS_MODE VPN_DNS_SERVERS VPN_DNS_SEARCH; do
  value=$(printenv "$name")
  if [ -n "$value" ]; then set -- "$@" --setenv "$name" "$value"; fi
done

exec openvpn --config "$RUN/profile.ovpn" "$@" --script-security 2 --up /usr/local/bin/vpn-up --route-up /usr/local/bin/vpn-route-up --down /usr/local/bin/vpn-down --management "$RUN/mgmt.sock" unix --auth-retry none
`;

const UP = `#!/bin/sh
# OpenVPN --up hook. Runs before routes are installed: saves the pushed
# settings and exits non-zero (fatal for OpenVPN) when a pushed route or the
# tunnel subnet overlaps this container's Docker network.
set -f
RUN=/run/vpn
rm -f "$RUN/connected"
env | grep -E '^(ifconfig_local|ifconfig_netmask|ifconfig_remote|route_vpn_gateway|route_network_[0-9]+|route_netmask_[0-9]+|route_gateway_[0-9]+|foreign_option_[0-9]+)=' > "$RUN/pushed.env.tmp"
mv "$RUN/pushed.env.tmp" "$RUN/pushed.env"

[ -n "$VPN_DOCKER_SUBNET" ] || exit 0

ip2int() {
  case "$1" in ''|*[!0-9.]*|.*|*.|*..*) echo x; return;; esac
  old=$IFS; IFS=.; set -- $1; IFS=$old
  [ $# -eq 4 ] || { echo x; return; }
  for o in "$1" "$2" "$3" "$4"; do
    case "$o" in ''|0?*) echo x; return;; esac
    [ "$o" -le 255 ] 2>/dev/null || { echo x; return; }
  done
  echo $(( ($1 << 24) + ($2 << 16) + ($3 << 8) + $4 ))
}

dn=$(ip2int "$(echo "$VPN_DOCKER_SUBNET" | cut -d/ -f1)")
dpfx=$(echo "$VPN_DOCKER_SUBNET" | cut -d/ -f2)
dm=$(( (4294967295 << (32 - dpfx)) & 4294967295 ))
status=0

check() {
  n=$(ip2int "$1")
  m=$(ip2int "$2")
  if [ "$n" = x ] || [ "$m" = x ]; then return 0; fi
  c=$(( m & dm ))
  if [ $(( n & c )) -eq $(( dn & c )) ]; then
    if [ "$m" -eq 0 ] || [ "$m" -eq 2147483648 ]; then
      echo "VPN_TUNNEL_REFUSED: pushed full-tunnel $3 $1/$2 covers the tunnel's Docker network $VPN_DOCKER_SUBNET; add extraDirectives ['pull-filter ignore redirect-gateway'] or use a split-tunnel profile"
    else
      echo "VPN_TUNNEL_REFUSED: pushed $3 $1/$2 overlaps the tunnel's Docker network $VPN_DOCKER_SUBNET; set a different network.subnet"
    fi
    status=1
  fi
}

for var in $(env | grep -E '^route_network_[0-9]+=' | cut -d= -f1); do
  idx=$(echo "$var" | sed 's/route_network_//')
  mask=$(printenv "route_netmask_$idx")
  [ -n "$mask" ] || mask=255.255.255.255
  check "$(printenv "$var")" "$mask" route
done
if [ -n "$ifconfig_local" ]; then
  mask=$(printenv ifconfig_netmask)
  [ -n "$mask" ] || mask=255.255.255.255
  check "$ifconfig_local" "$mask" "tunnel subnet"
fi
exit $status
`;

const ROUTE_UP = `#!/bin/sh
# OpenVPN --route-up hook: point DNS at the VPN's servers (when configured)
# and record that the tunnel is up.
set -f
RUN=/run/vpn

is_ipv4() {
  case "$1" in ''|*[!0-9.]*|.*|*.|*..*) return 1;; esac
  old=$IFS; IFS=.; set -- $1; IFS=$old
  [ $# -eq 4 ] || return 1
  for o in "$1" "$2" "$3" "$4"; do
    case "$o" in ''|0?*) return 1;; esac
    [ "$o" -le 255 ] 2>/dev/null || return 1
  done
  return 0
}

is_domain() {
  case "$1" in ''|*[!A-Za-z0-9.-]*|-*|*-|*..*|.*|*.) return 1;; esac
  return 0
}

raw_servers=""
raw_domains=""
case "$VPN_DNS_MODE" in
  custom)
    raw_servers="$VPN_DNS_SERVERS"
    raw_domains="$VPN_DNS_SEARCH"
    ;;
  pushed)
    for var in $(env | grep -E '^foreign_option_[0-9]+=' | cut -d= -f1); do
      set -- $(printenv "$var")
      [ "$1" = dhcp-option ] || continue
      case "$2" in
        DNS) raw_servers="$raw_servers $3" ;;
        DOMAIN|DOMAIN-SEARCH) raw_domains="$raw_domains $3" ;;
      esac
    done
    ;;
esac

servers=""
for s in $raw_servers; do
  if is_ipv4 "$s"; then servers="$servers $s"; fi
done
domains=""
for d in $raw_domains; do
  if is_domain "$d"; then domains="$domains $d"; fi
done
servers=$(echo $servers)
domains=$(echo $domains)

if [ -n "$servers" ]; then
  [ -f "$RUN/resolv.orig" ] || cp /etc/resolv.conf "$RUN/resolv.orig"
  {
    if [ -n "$domains" ]; then echo "search $domains"; fi
    for s in $servers; do echo "nameserver $s"; done
    grep -E '^options' "$RUN/resolv.orig"
  } > "$RUN/resolv.new"
  cat "$RUN/resolv.new" > /etc/resolv.conf
  echo "vpn-tunnel: DNS servers set to $servers"
fi
date -u +%Y-%m-%dT%H:%M:%SZ > "$RUN/connected"
exit 0
`;

const DOWN = `#!/bin/sh
# OpenVPN --down hook: clear the connected timestamp when the TUN closes.
rm -f /run/vpn/connected
exit 0
`;

const STATE = `#!/bin/sh
# Print tunnel state as KEY=value lines, then the saved pushed settings.
set -f
RUN=/run/vpn
if [ -f "$RUN/ready" ]; then echo "profile=delivered"; else echo "profile=waiting"; fi
if [ -S "$RUN/mgmt.sock" ]; then
  # Pause before quit: on stdin EOF nc disconnects before OpenVPN answers.
  line=$( { echo state; sleep 0.5; echo quit; } | nc -U -w 3 "$RUN/mgmt.sock" 2>/dev/null | grep -E '^[0-9]+,' | tail -n 1 | tr -d '[:cntrl:]')
  echo "openvpn=$(echo "$line" | cut -d, -f2)"
  echo "vpnaddress=$(echo "$line" | cut -d, -f4)"
fi
if [ -f "$RUN/connected" ]; then echo "connected=$(cat "$RUN/connected")"; fi
if [ -f "$RUN/pushed.env" ]; then cat "$RUN/pushed.env"; fi
exit 0
`;

const PROBE = `#!/bin/sh
# TCP reachability probes, run in parallel.
# Usage: vpn-probe TIMEOUT_SECONDS host,port [host,port ...]
# Prints one "host,port,result,latencyMs" line per target.
set -f
t=$1
shift
now() { awk '{print int($1 * 100)}' /proc/uptime; }
for spec in "$@"; do
  (
    host=$(echo "$spec" | cut -d, -f1)
    port=$(echo "$spec" | cut -d, -f2)
    start=$(now)
    out=$(nc -4 -z -v -w "$t" "$host" "$port" 2>&1)
    rc=$?
    end=$(now)
    ms=$(( (end - start) * 10 ))
    if [ $rc -eq 0 ]; then
      res=open
    else
      case "$out" in
        *refused*) res=refused ;;
        *"timed out"*|*imeout*) res=timeout ;;
        *resolve*|*resolution*|*"not known"*|*"no address"*|*"Try again"*) res=dns ;;
        *) res=error ;;
      esac
    fi
    echo "$host,$port,$res,$ms"
  ) &
done
wait
`;

const KILL_EXEC = `#!/bin/sh
# Kill every process the exec method started: they run as nobody (uid 65534),
# and nothing else in this container does.
for dir in /proc/[0-9]*; do
  uid=$(awk '/^Uid:/ {print $2}' "$dir/status" 2>/dev/null)
  if [ "$uid" = 65534 ]; then kill -9 "$(basename "$dir")" 2>/dev/null; fi
done
exit 0
`;

/** Files of the image's build context, by name. */
export const IMAGE_FILES: Record<string, string> = {
  "Dockerfile": DOCKERFILE,
  "vpn-entrypoint": ENTRYPOINT,
  "vpn-up": UP,
  "vpn-route-up": ROUTE_UP,
  "vpn-down": DOWN,
  "vpn-state": STATE,
  "vpn-probe": PROBE,
  "vpn-kill-exec": KILL_EXEC,
};

/** Tag for the built image: content-addressed, so editing a script rebuilds it. */
export async function imageTag(): Promise<string> {
  const text = Object.keys(IMAGE_FILES).sort()
    .map((name) => `${name}\n${IMAGE_FILES[name].replace(/\r\n/g, "\n")}`)
    .join("\n");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `swamp-vpn-tunnel:${hex.slice(0, 12)}`;
}
