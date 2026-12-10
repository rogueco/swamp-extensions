import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import {
  defaultSubnetFor,
  formatCidr,
  isFullTunnelRoute,
  maskToPrefix,
  overlappingPushedNetworks,
  overlaps,
  parseCidr,
  parseIpv4,
  parsePushedEnv,
} from "./net.ts";

Deno.test("parseIpv4 accepts dotted quads only and rejects leading zeros", () => {
  assertEquals(parseIpv4("192.0.2.1"), 0xc0000201);
  assertEquals(parseIpv4("255.255.255.255"), 0xffffffff);
  assertEquals(parseIpv4("0.0.0.0"), 0);
  assertEquals(parseIpv4("010.0.0.1"), null);
  assertEquals(parseIpv4("192.00.2.1"), null);
  assertEquals(parseIpv4("256.0.0.1"), null);
  assertEquals(parseIpv4("1.2.3"), null);
  assertEquals(parseIpv4("db.example.com"), null);
});

Deno.test("maskToPrefix rejects non-contiguous masks", () => {
  assertEquals(maskToPrefix(parseIpv4("255.255.0.0")!), 16);
  assertEquals(maskToPrefix(0), 0);
  assertEquals(maskToPrefix(parseIpv4("255.0.255.0")!), null);
});

Deno.test("parseCidr normalises the base address and rejects leading-zero prefixes", () => {
  assertEquals(formatCidr(parseCidr("198.51.100.77/24")!), "198.51.100.0/24");
  assertEquals(formatCidr(parseCidr("0.0.0.0/0")!), "0.0.0.0/0");
  assertEquals(parseCidr("198.51.100.0/08"), null);
  assertEquals(parseCidr("198.51.100.0/33"), null);
});

Deno.test("overlaps detects containment both ways", () => {
  const wide = parseCidr("198.18.0.0/16")!;
  assert(overlaps(wide, parseCidr("198.18.100.0/28")!));
  assert(overlaps(parseCidr("198.18.100.0/28")!, wide));
  assert(!overlaps(wide, parseCidr("198.19.0.0/16")!));
  assert(overlaps(parseCidr("0.0.0.0/0")!, wide));
});

Deno.test("isFullTunnelRoute flags /0 and /1 routes", () => {
  assert(isFullTunnelRoute("0.0.0.0/0"));
  assert(isFullTunnelRoute("0.0.0.0/1"));
  assert(isFullTunnelRoute("128.0.0.0/1"));
  assert(!isFullTunnelRoute("192.0.2.0/24"));
  assert(!isFullTunnelRoute("198.18.0.0/15"));
});

Deno.test("defaultSubnetFor is a stable /28 in 198.18.0.0/15", async () => {
  const a = await defaultSubnetFor("tunnel-a");
  assertEquals(a, await defaultSubnetFor("tunnel-a"));
  const net = parseCidr(a)!;
  assertEquals(net.prefix, 28);
  assert(overlaps(net, parseCidr("198.18.0.0/15")!));
  assert(a !== "198.18.0.0/28");
});

const PUSHED = [
  "ifconfig_local=10.8.0.39",
  "ifconfig_netmask=255.255.255.0",
  "route_network_1=172.16.0.0",
  "route_netmask_1=255.255.0.0",
  "route_gateway_1=10.8.0.1",
  "route_network_2=192.0.2.0",
  "route_netmask_2=255.255.255.0",
  "foreign_option_1=dhcp-option DNS 10.8.0.2",
  "foreign_option_2=dhcp-option DOMAIN corp.example.com",
  "foreign_option_3=dhcp-option DNS not-an-ip",
  "profile=delivered",
].join("\n");

Deno.test("parsePushedEnv extracts routes, address and DNS", () => {
  const p = parsePushedEnv(PUSHED);
  assertEquals(p.vpnAddress, "10.8.0.39");
  assertEquals(p.vpnNetwork, "10.8.0.0/24");
  assertEquals(p.routes, [
    { network: "172.16.0.0/16", gateway: "10.8.0.1" },
    { network: "192.0.2.0/24", gateway: null },
  ]);
  assertEquals(p.dns, ["10.8.0.2"]);
  assertEquals(p.searchDomains, ["corp.example.com"]);
});

Deno.test("overlappingPushedNetworks flags routes and the tunnel subnet", () => {
  const p = parsePushedEnv(PUSHED);
  assertEquals(overlappingPushedNetworks(p, parseCidr("172.16.250.0/28")!), [
    "172.16.0.0/16",
  ]);
  assertEquals(overlappingPushedNetworks(p, parseCidr("10.8.0.0/28")!), [
    "10.8.0.0/24",
  ]);
  assertEquals(overlappingPushedNetworks(p, parseCidr("198.18.4.0/28")!), []);
});
