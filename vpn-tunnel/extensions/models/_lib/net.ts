/**
 * IPv4 helpers and parsing of the settings OpenVPN exports to its `--up` hook.
 *
 * Everything here is pure so it can be unit tested without Docker.
 */

/** A parsed IPv4 network. `base` and `mask` are unsigned 32-bit integers. */
export interface Ipv4Net {
  base: number;
  mask: number;
  prefix: number;
}

/** Parse a dotted-quad IPv4 address into an unsigned 32-bit integer, or null. */
export function parseIpv4(text: string): number | null {
  const parts = text.trim().split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

/** Format an unsigned 32-bit integer as a dotted-quad IPv4 address. */
export function formatIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");
}

/** Build the netmask integer for a prefix length (0-32). */
export function prefixToMask(prefix: number): number {
  if (prefix <= 0) return 0;
  return (0xffffffff << (32 - prefix)) >>> 0;
}

/** Convert a dotted netmask to a prefix length, or null if it is not contiguous. */
export function maskToPrefix(mask: number): number | null {
  let prefix = 0;
  let seenZero = false;
  for (let bit = 31; bit >= 0; bit--) {
    const set = ((mask >>> bit) & 1) === 1;
    if (set && seenZero) return null;
    if (set) prefix++;
    else seenZero = true;
  }
  return prefix;
}

/** Parse `a.b.c.d/n` into a network, or null when malformed. */
export function parseCidr(text: string): Ipv4Net | null {
  const match = /^(\d+\.\d+\.\d+\.\d+)\/(0|[1-9]\d?)$/.exec(text.trim());
  if (!match) return null;
  const addr = parseIpv4(match[1]);
  const prefix = Number(match[2]);
  if (addr === null || prefix > 32) return null;
  const mask = prefixToMask(prefix);
  return { base: (addr & mask) >>> 0, mask, prefix };
}

/** Build a network from an address and dotted netmask, or null when malformed. */
export function netFromMask(address: string, netmask: string): Ipv4Net | null {
  const addr = parseIpv4(address);
  const mask = parseIpv4(netmask);
  if (addr === null || mask === null) return null;
  const prefix = maskToPrefix(mask);
  if (prefix === null) return null;
  return { base: (addr & mask) >>> 0, mask, prefix };
}

/** Format a network as `a.b.c.d/n`. */
export function formatCidr(net: Ipv4Net): string {
  return `${formatIpv4(net.base)}/${net.prefix}`;
}

/** True when two networks share at least one address. */
export function overlaps(a: Ipv4Net, b: Ipv4Net): boolean {
  const common = (a.mask & b.mask) >>> 0;
  return ((a.base & common) >>> 0) === ((b.base & common) >>> 0);
}

/** True when an address lies inside a network. */
export function contains(net: Ipv4Net, address: number): boolean {
  return ((address & net.mask) >>> 0) === net.base;
}

/**
 * Pick a deterministic /28 inside 198.18.0.0/15 (the RFC 2544 benchmarking
 * range, which VPNs rarely push) from a seed such as the definition name, so
 * that two tunnels on one machine get different Docker networks by default.
 */
export async function defaultSubnetFor(seed: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)),
  );
  // 198.18.0.0/15 holds 8192 /28 blocks; skip block 0 so .0.0 is never used.
  const block = 1 + (((digest[0] << 8) | digest[1]) % 8191);
  const base = (parseIpv4("198.18.0.0")! + block * 16) >>> 0;
  return `${formatIpv4(base)}/28`;
}

/** A route the server pushed. */
export interface PushedRoute {
  network: string;
  gateway: string | null;
}

/** The pushed settings the extension records (never secrets). */
export interface PushedSettings {
  vpnAddress: string | null;
  vpnNetwork: string | null;
  routes: PushedRoute[];
  dns: string[];
  searchDomains: string[];
}

/**
 * Parse the `KEY=value` lines the `--up` hook saves from OpenVPN's environment
 * (`route_network_N`, `route_netmask_N`, `route_gateway_N`, `ifconfig_local`,
 * `ifconfig_netmask`, `foreign_option_N`). Unknown keys are ignored.
 */
export function parsePushedEnv(text: string): PushedSettings {
  const env = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const eq = raw.indexOf("=");
    if (eq <= 0) continue;
    env.set(raw.slice(0, eq), raw.slice(eq + 1).trim());
  }

  const routes: PushedRoute[] = [];
  for (let i = 1; env.has(`route_network_${i}`); i++) {
    const net = netFromMask(
      env.get(`route_network_${i}`)!,
      env.get(`route_netmask_${i}`) ?? "255.255.255.255",
    );
    if (!net) continue;
    const gateway = env.get(`route_gateway_${i}`) ?? null;
    routes.push({
      network: formatCidr(net),
      gateway: gateway && parseIpv4(gateway) !== null ? gateway : null,
    });
  }

  const dns: string[] = [];
  const searchDomains: string[] = [];
  for (let i = 1; env.has(`foreign_option_${i}`); i++) {
    const option = env.get(`foreign_option_${i}`)!.split(/\s+/);
    if (option[0] !== "dhcp-option" || option.length < 3) continue;
    if (option[1] === "DNS" && parseIpv4(option[2]) !== null) {
      dns.push(option[2]);
    }
    if (option[1] === "DOMAIN" || option[1] === "DOMAIN-SEARCH") {
      if (/^[A-Za-z0-9.-]+$/.test(option[2])) searchDomains.push(option[2]);
    }
  }

  const local = env.get("ifconfig_local") ?? null;
  const vpnAddress = local && parseIpv4(local) !== null ? local : null;
  const netmask = env.get("ifconfig_netmask");
  const vpnNet = vpnAddress && netmask
    ? netFromMask(vpnAddress, netmask)
    : null;

  return {
    vpnAddress,
    vpnNetwork: vpnNet ? formatCidr(vpnNet) : null,
    routes,
    dns,
    searchDomains,
  };
}

/**
 * Return the pushed networks (routes and the tunnel's own subnet) that overlap
 * `subnet`. The container's `--up` hook enforces this before routes are
 * installed; this is the same rule, used as a second check and in tests.
 */
export function overlappingPushedNetworks(
  pushed: PushedSettings,
  subnet: Ipv4Net,
): string[] {
  const candidates = pushed.routes.map((r) => r.network);
  if (pushed.vpnNetwork) candidates.push(pushed.vpnNetwork);
  else if (pushed.vpnAddress) candidates.push(`${pushed.vpnAddress}/32`);
  return candidates.filter((cidr) => {
    const net = parseCidr(cidr);
    return net !== null && overlaps(net, subnet);
  });
}

/**
 * True for `/0` or `/1` routes pushed by full-tunnel (`redirect-gateway`)
 * profiles, which cannot be resolved by picking a different `network.subnet`.
 */
export function isFullTunnelRoute(cidr: string): boolean {
  const net = parseCidr(cidr);
  return net !== null && net.prefix <= 1;
}
