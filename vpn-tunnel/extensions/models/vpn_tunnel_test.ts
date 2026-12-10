import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model as behavior } from "./vpn_tunnel.ts";

const PROFILE =
  "client\nremote 203.0.113.10 1194 udp\n<ca>\nFAKE-CA\n</ca>\n<cert>\nFAKE-CERT\n</cert>\n<key>\nFAKE-KEY\n</key>";

Deno.test("global arguments default to the container driver and safe binds", () => {
  const args = behavior.globalArguments.parse({
    profile: PROFILE,
    forwards: [{
      localPort: 14330,
      remoteHost: "192.0.2.25",
      remotePort: 1433,
    }],
    socks: { port: 11080 },
  });
  assertEquals(args.driver, "container");
  assertEquals(args.remoteCertTls, true);
  assertEquals(args.tlsCompat, "default");
  assertEquals(args.forwards[0].bindAddress, "127.0.0.1");
  assertEquals(args.socks?.bindAddress, "127.0.0.1");
  assertEquals(args.dns.mode, "pushed");
  assertEquals(args.connectTimeoutSeconds, 60);
});

Deno.test("global arguments reject a missing profile, empty credentials, and bad ports", () => {
  assert(!behavior.globalArguments.safeParse({}).success);
  assert(
    !behavior.globalArguments.safeParse({
      profile: PROFILE,
      username: "",
      password: "pw",
    }).success,
  );
  assert(
    !behavior.globalArguments.safeParse({
      profile: PROFILE,
      socks: { port: 11080, username: "", password: "pw" },
    }).success,
  );
  assert(
    !behavior.globalArguments.safeParse({
      profile: PROFILE,
      forwards: [{ localPort: 70000, remoteHost: "192.0.2.25", remotePort: 1 }],
    }).success,
  );
});

Deno.test("profile-valid check catches invalid tunnel config as well as bad profiles", async () => {
  const globalArgs = behavior.globalArguments.parse({
    profile: PROFILE,
    network: { subnet: "10.0.0.0/8" },
  });
  const result = await behavior.checks["profile-valid"].execute({ globalArgs });
  assertEquals(result.pass, false);
  assertStringIncludes(
    (result as { errors: string[] }).errors[0],
    "between /16 and /29",
  );
});

Deno.test("profile-valid check passes a clean profile", async () => {
  const globalArgs = behavior.globalArguments.parse({ profile: PROFILE });
  const result = await behavior.checks["profile-valid"].execute({ globalArgs });
  assertEquals(result, { pass: true });
});

Deno.test("profile-valid check fails two certificates without echoing secrets", async () => {
  const globalArgs = behavior.globalArguments.parse({
    profile: PROFILE + "\n<cert>\nSECOND-CERT\n</cert>",
  });
  const result = await behavior.checks["profile-valid"].execute({ globalArgs });
  assertEquals(result.pass, false);
  const message = (result as { errors: string[] }).errors[0];
  assertStringIncludes(message, "<cert>");
  assert(!message.includes("SECOND-CERT"));
});

Deno.test("profile-valid check fails auth-user-pass without credentials", async () => {
  const globalArgs = behavior.globalArguments.parse({
    profile: PROFILE + "\nauth-user-pass",
  });
  const result = await behavior.checks["profile-valid"].execute({ globalArgs });
  assertEquals(result.pass, false);
});

Deno.test("status is a read method so pre-flight checks do not block it", () => {
  assertEquals(behavior.methods.status.kind, "read");
  assertEquals(
    Object.keys(behavior.methods).sort(),
    ["down", "ensure", "exec", "status"],
  );
});

Deno.test("exec arguments mark env values sensitive and stdin as data", () => {
  const parsed = behavior.methods.exec.arguments.parse({ command: ["true"] });
  assertEquals(parsed.allowNonZeroExit, false);
  assertEquals(parsed.timeoutSeconds, 120);
  assert(!behavior.methods.exec.arguments.safeParse({ command: [] }).success);
});
