import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import {
  Docker,
  DockerError,
  type DockerRunner,
  type RunOptions,
} from "./docker.ts";
import { IMAGE_FILES } from "./image.ts";
import {
  buildPlan,
  diagnosticLines,
  downTunnel,
  ensureTunnel,
  execInTunnel,
  LABEL_CONFIG_HASH,
  LABEL_DEFINITION,
  LABEL_IDENTITY,
  LABEL_OWNER,
  parseProbes,
  resolveSubnet,
  type TunnelConfig,
  tunnelStatus,
  validateConfig,
} from "./tunnel.ts";

const SECRET_KEY = "FAKE-PRIVATE-KEY-MATERIAL";
const PROFILE =
  `client\ndev tun\nremote 203.0.113.10 1194 udp\n<ca>\nFAKE-CA\n</ca>\n<cert>\nFAKE-CERT\n</cert>\n<key>\n${SECRET_KEY}\n</key>`;

function config(overrides: Partial<TunnelConfig> = {}): TunnelConfig {
  return {
    definitionName: "test-tunnel",
    profile: PROFILE,
    remoteCertTls: true,
    tlsCompat: "default",
    extraDirectives: [],
    network: { subnet: "198.18.40.0/28" },
    forwards: [{
      localPort: 14330,
      remoteHost: "192.0.2.25",
      remotePort: 1433,
      bindAddress: "127.0.0.1",
    }],
    dns: { mode: "pushed", servers: [], searchDomains: [] },
    targets: [{ host: "192.0.2.25", port: 1433 }],
    connectTimeoutSeconds: 5,
    ...overrides,
  };
}

const CONNECTED_STATE = [
  "profile=delivered",
  "openvpn=CONNECTED",
  "vpnaddress=10.9.0.5",
  "connected=2026-01-01T00:00:00Z",
  "ifconfig_local=10.9.0.5",
  "ifconfig_netmask=255.255.255.0",
  "route_network_1=192.0.2.0",
  "route_netmask_1=255.255.255.0",
  "route_gateway_1=10.9.0.1",
].join("\n");

interface Container {
  running: boolean;
  status: string;
  labels: Record<string, string>;
}

/** An in-memory stand-in for the docker CLI. */
class FakeDocker {
  containers = new Map<string, Container>();
  networks = new Map<
    string,
    { subnet: string; labels: Record<string, string> }
  >();
  calls: Array<{ args: string[]; stdin?: string }> = [];
  state = CONNECTED_STATE;
  logs = "";
  probeOutput = "";
  othersWithIdentity: string[] = [];
  exitOnStart = false;
  /** Files delivered into the tunnel container's tmpfs, by path. */
  files = new Map<string, string>();
  /** Make exec calls whose command starts with this report a timeout. */
  timeoutCommand: string | null = null;

  runner: DockerRunner = (args: string[], opts: RunOptions = {}) => {
    this.calls.push({ args, stdin: opts.stdin });
    const ok = (stdout = "") =>
      Promise.resolve({ code: 0, stdout, stderr: "" });
    const fail = (stderr = "") =>
      Promise.resolve({ code: 1, stdout: "", stderr });
    const [cmd, sub] = args;
    if (cmd === "image") return ok("sha256:x");
    if (cmd === "ps") return ok(this.othersWithIdentity.join("\n"));
    if (cmd === "container" && sub === "inspect") {
      const c = this.containers.get(args[2]);
      if (!c) return fail("No such container");
      return ok(JSON.stringify([{
        Name: `/${args[2]}`,
        State: {
          Running: c.running,
          Status: c.status,
          ExitCode: c.running ? 0 : 1,
        },
        Config: { Labels: c.labels },
      }]));
    }
    if (cmd === "network" && sub === "inspect") {
      const n = this.networks.get(args[2]);
      if (!n) return fail("not found");
      return ok(
        JSON.stringify([{
          Name: args[2],
          IPAM: { Config: [{ Subnet: n.subnet }] },
          Labels: n.labels,
          Containers: {},
        }]),
      );
    }
    if (cmd === "network" && sub === "create") {
      const name = args[args.length - 1];
      const labels: Record<string, string> = {};
      args.forEach((a, i) => {
        if (a === "--label") {
          const [k, v] = args[i + 1].split("=");
          labels[k] = v;
        }
      });
      this.networks.set(name, {
        subnet: args[args.indexOf("--subnet") + 1],
        labels,
      });
      return ok();
    }
    if (cmd === "network" && sub === "rm") {
      this.networks.delete(args[2]);
      return ok();
    }
    if (cmd === "run" && sub === "-d") {
      const name = args[args.indexOf("--name") + 1];
      const labels: Record<string, string> = {};
      args.forEach((a, i) => {
        if (a === "--label") {
          const eq = args[i + 1].indexOf("=");
          labels[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
        }
      });
      this.containers.set(name, {
        running: !this.exitOnStart,
        status: this.exitOnStart ? "exited" : "running",
        labels,
      });
      return ok("abc123");
    }
    if (cmd === "run" && sub === "--rm") {
      if (args.includes(this.timeoutCommand ?? "\0")) {
        return Promise.resolve({
          code: 143,
          stdout: "",
          stderr: "",
          timedOut: true,
        });
      }
      return ok("sidecar-out");
    }
    if (cmd === "rm") {
      this.containers.delete(args[2]);
      return ok();
    }
    if (cmd === "logs") return ok(this.logs);
    if (cmd === "exec") {
      // Skip flags (-i, -u <user>, -e <var>) to locate container + command.
      let idx = 1;
      while (idx < args.length && args[idx].startsWith("-")) {
        idx += args[idx] === "-u" || args[idx] === "-e" ? 2 : 1;
      }
      const command = args.slice(idx + 1);
      if (command[0] === this.timeoutCommand) {
        return Promise.resolve({
          code: 143,
          stdout: "partial",
          stderr: "",
          timedOut: true,
        });
      }
      if (command[0] === "vpn-state") return ok(this.state);
      if (command[0] === "vpn-probe") return ok(this.probeOutput);
      if (command[0] === "sh" && opts.stdin !== undefined) {
        const path = /cat > (\S+)\.tmp/.exec(command[2] ?? "")?.[1];
        if (path) this.files.set(path, opts.stdin);
        return ok();
      }
      if (command[0] === "cat") {
        const content = this.files.get(command[1]);
        return content === undefined ? fail("No such file") : ok(content);
      }
      return ok("exec-out");
    }
    return fail(`unexpected: ${args.join(" ")}`);
  };
}

const logger = { info() {}, warning() {}, debug() {} };

function deps(fake: FakeDocker) {
  return {
    docker: new Docker(fake.runner),
    logger,
    sleep: () => Promise.resolve(),
    buildImage: () => Promise.resolve(),
  };
}

Deno.test("ensure starts a tunnel and delivers secrets only on stdin", async () => {
  const fake = new FakeDocker();
  const record = await ensureTunnel(
    config({
      profile: PROFILE + "\nauth-user-pass",
      username: "alice",
      password: "hunter2-secret",
    }),
    deps(fake),
  );
  assertEquals(record.state, "up");
  assertEquals(record.reused, false);
  assertEquals(record.routes, [{
    network: "192.0.2.0/24",
    gateway: "10.9.0.1",
  }]);
  assertEquals(record.forwards[0].localPort, 14330);

  const allArgs = fake.calls.flatMap((c) => c.args).join(" ");
  assert(
    !allArgs.includes(SECRET_KEY),
    "profile must never appear in docker arguments",
  );
  assert(
    !allArgs.includes("hunter2-secret"),
    "password must never appear in docker arguments",
  );
  const delivered = fake.calls.find((c) => c.stdin?.includes(SECRET_KEY));
  assert(delivered, "profile delivered via stdin");
  assertStringIncludes(delivered.args.join(" "), "umask 077");
  assert(fake.calls.some((c) => c.stdin === "alice\nhunter2-secret\n"));

  const json = JSON.stringify(record);
  assert(
    !json.includes(SECRET_KEY) && !json.includes("hunter2-secret"),
    "record holds no secrets",
  );

  const run = fake.calls.find((c) => c.args[0] === "run")!.args;
  assert(run.includes("NET_ADMIN") && run.includes("/dev/net/tun"));
  assert(run.includes("127.0.0.1:14330:10000"));
  assertEquals(
    fake.networks.get("swamp-vpn-test-tunnel")?.subnet,
    "198.18.40.0/28",
  );
});

Deno.test("ensure skips writing auth file when profile has no auth-user-pass", async () => {
  const fake = new FakeDocker();
  await ensureTunnel(
    config({ username: "alice", password: "hunter2-secret" }),
    deps(fake),
  );
  assert(!fake.calls.some((c) => c.stdin === "alice\nhunter2-secret\n"));
});

Deno.test("ensure reuses a connected tunnel with the same configuration", async () => {
  const fake = new FakeDocker();
  const cfg = config();
  const { imageTag } = await import("./image.ts");
  const plan = await buildPlan(cfg, await imageTag(), "198.18.40.0/28");
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: {
      [LABEL_DEFINITION]: "test-tunnel",
      [LABEL_CONFIG_HASH]: plan.configHash,
    },
  });
  fake.files.set("/run/vpn/secrets.sha256", `${plan.secretsHash}\n`);
  fake.probeOutput = "192.0.2.25,1433,open,12";
  const record = await ensureTunnel(cfg, deps(fake));
  assertEquals(record.reused, true);
  assert(
    !fake.calls.some((c) => c.args[0] === "run"),
    "must not start a new container",
  );
  assert(
    !fake.calls.some((c) => c.args[0] === "rm"),
    "must not remove the running container",
  );
});

async function connectedFake(probeOutput: string): Promise<FakeDocker> {
  const fake = new FakeDocker();
  const { imageTag } = await import("./image.ts");
  const plan = await buildPlan(config(), await imageTag(), "198.18.40.0/28");
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: {
      [LABEL_DEFINITION]: "test-tunnel",
      [LABEL_CONFIG_HASH]: plan.configHash,
    },
  });
  fake.files.set("/run/vpn/secrets.sha256", `${plan.secretsHash}\n`);
  fake.probeOutput = probeOutput;
  return fake;
}

Deno.test("ensure recreates a connected tunnel when no target answers", async () => {
  const fake = await connectedFake("192.0.2.25,1433,timeout,5000");
  const record = await ensureTunnel(config(), deps(fake));
  assertEquals(record.reused, false);
  assert(fake.calls.some((c) => c.args[0] === "rm"));
  assert(fake.calls.some((c) => c.args[0] === "run"));
});

Deno.test("ensure reuses a connected tunnel when a target refuses", async () => {
  const fake = await connectedFake("192.0.2.25,1433,refused,8");
  const record = await ensureTunnel(config(), deps(fake));
  assertEquals(record.reused, true);
  assert(!fake.calls.some((c) => c.args[0] === "rm"));
});

Deno.test("ensure reuses a connected tunnel without probing when no targets are declared", async () => {
  const fake = new FakeDocker();
  const cfg = config({ targets: [] });
  const { imageTag } = await import("./image.ts");
  const plan = await buildPlan(cfg, await imageTag(), "198.18.40.0/28");
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: {
      [LABEL_DEFINITION]: "test-tunnel",
      [LABEL_CONFIG_HASH]: plan.configHash,
    },
  });
  fake.files.set("/run/vpn/secrets.sha256", `${plan.secretsHash}\n`);
  const record = await ensureTunnel(cfg, deps(fake));
  assertEquals(record.reused, true);
  assert(!fake.calls.some((c) => c.args.includes("vpn-probe")));
});

Deno.test("ensure recreates the container when the configuration changed", async () => {
  const fake = new FakeDocker();
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: { [LABEL_DEFINITION]: "test-tunnel", [LABEL_CONFIG_HASH]: "stale" },
  });
  const record = await ensureTunnel(config(), deps(fake));
  assertEquals(record.reused, false);
  assert(fake.calls.some((c) => c.args[0] === "rm"));
  assert(fake.calls.some((c) => c.args[0] === "run"));
});

Deno.test("ensure refuses a second session with the same certificate", async () => {
  const fake = new FakeDocker();
  fake.othersWithIdentity = ["swamp-vpn-other"];
  await assertRejects(
    () => ensureTunnel(config(), deps(fake)),
    Error,
    "swamp-vpn-other",
  );
  assert(
    fake.calls.some((c) =>
      c.args.join(" ").includes(`label=${LABEL_IDENTITY}=`)
    ),
  );
});

Deno.test("ensure refuses to touch a container it does not own", async () => {
  const fake = new FakeDocker();
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: {},
  });
  await assertRejects(
    () => ensureTunnel(config(), deps(fake)),
    Error,
    "not managed",
  );
});

Deno.test("ensure removes the tunnel when a pushed route overlaps its network", async () => {
  const fake = new FakeDocker();
  const cfg = config({
    network: { subnet: "192.0.2.240/28" },
    forwards: [],
    targets: [],
  });
  await assertRejects(() => ensureTunnel(cfg, deps(fake)), Error, "overlap");
  assertEquals(fake.containers.size, 0);
});

Deno.test("ensure reports filtered diagnostics when the container stops", async () => {
  const fake = new FakeDocker();
  fake.exitOnStart = true;
  fake.logs = [
    "2026-01-01 00:00:00 us=1   tls_auth_file = '[INLINE]'",
    "2026-01-01 00:00:01 us=2 TLS Error: incoming packet authentication failed from [AF_INET]203.0.113.10:1194",
    "2026-01-01 00:00:02 us=3 PUSH: Received control message: 'PUSH_REPLY,auth-token SECRET'",
    "2026-01-01 00:00:03 us=4 VPN_TUNNEL_REFUSED: pushed route 192.0.2.0/255.255.255.0 overlaps",
  ].join("\n");
  const err = await assertRejects(
    () => ensureTunnel(config(), deps(fake)),
    Error,
  );
  assertStringIncludes(err.message, "TLS Error");
  assertStringIncludes(err.message, "VPN_TUNNEL_REFUSED");
  assert(!err.message.includes("auth-token"));
  assert(!err.message.includes("tls_auth_file"));
  assertEquals(fake.containers.size, 0, "failed container is removed");
});

Deno.test("ensure times out and cleans up when OpenVPN never connects", async () => {
  const fake = new FakeDocker();
  fake.state = "profile=delivered\nopenvpn=WAIT\n";
  const cfg = config({ connectTimeoutSeconds: 5 });
  let t = 0;
  const realNow = Date.now;
  Date.now = () => (t += 3000);
  try {
    await assertRejects(
      () => ensureTunnel(cfg, deps(fake)),
      Error,
      "did not connect",
    );
  } finally {
    Date.now = realNow;
  }
  assertEquals(fake.containers.size, 0);
});

Deno.test("validateConfig catches bad forwards, binds and subnets", () => {
  const cfg = config({
    forwards: [
      {
        localPort: 1,
        remoteHost: "bad host",
        remotePort: 1,
        bindAddress: "127.0.0.1",
      },
      {
        localPort: 1,
        remoteHost: "198.18.40.5",
        remotePort: 1,
        bindAddress: "localhost",
      },
    ],
    username: "only-user",
  });
  const errors = validateConfig(cfg, "198.18.40.0/28").join("\n");
  assertStringIncludes(errors, "not a hostname or IPv4");
  assertStringIncludes(errors, "inside the tunnel's Docker network");
  assertStringIncludes(errors, "bindAddress");
  assertStringIncludes(errors, "both username and password");
  assertStringIncludes(
    validateConfig(config(), "10.0.0.0/8").join(),
    "between /16 and /29",
  );
});

Deno.test("status reports absent without a container and probes when up", async () => {
  const fake = new FakeDocker();
  const absent = await tunnelStatus(config(), deps(fake), {
    probeTimeoutSeconds: 3,
  });
  assertEquals(absent.state, "absent");
  assertEquals(absent.probes[0].result, "skipped");

  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: { [LABEL_DEFINITION]: "test-tunnel" },
  });
  fake.probeOutput = "192.0.2.25,1433,open,40\n";
  const up = await tunnelStatus(config(), deps(fake), {
    probeTimeoutSeconds: 3,
  });
  assertEquals(up.state, "up");
  assertEquals(up.reachable, 1);
  assertEquals(up.probes[0], {
    name: "target-1",
    host: "192.0.2.25",
    port: 1433,
    result: "open",
    latencyMs: 40,
  });
  assertEquals(up.routes, ["192.0.2.0/24"]);
});

Deno.test("parseProbes keeps target order and marks missing results as errors", () => {
  const out = parseProbes("b.example.com,22,refused,10\n", [
    { host: "a.example.com", port: 80 },
    { host: "b.example.com", port: 22, name: "ssh" },
  ]);
  assertEquals(out.map((p) => p.result), ["error", "refused"]);
  assertEquals(out[1].name, "ssh");
});

Deno.test("exec refuses when the tunnel is not connected and passes env by name", async () => {
  const fake = new FakeDocker();
  await assertRejects(
    () =>
      execInTunnel(config(), deps(fake), {
        command: ["true"],
        timeoutSeconds: 5,
      }),
    Error,
    "not running",
  );
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: { [LABEL_DEFINITION]: "test-tunnel" },
  });
  const rec = await execInTunnel(config(), deps(fake), {
    command: ["sqlcmd", "-Q", "select 1"],
    image: "example/sqltools",
    env: { SQLCMDPASSWORD: "pw-secret" },
    timeoutSeconds: 5,
  });
  assertEquals(rec.stdout, "sidecar-out");
  const call = fake.calls.find((c) =>
    c.args[0] === "run" && c.args[1] === "--rm"
  )!;
  assert(call.args.includes("container:swamp-vpn-test-tunnel"));
  assert(call.args.includes("SQLCMDPASSWORD"));
  assert(
    !call.args.join(" ").includes("pw-secret"),
    "env values never go on the command line",
  );
});

Deno.test("down is idempotent and only removes what it owns", async () => {
  const fake = new FakeDocker();
  const gone = await downTunnel(config(), deps(fake));
  assertEquals(gone.state, "down");

  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: {},
  });
  await assertRejects(
    () => downTunnel(config(), deps(fake)),
    Error,
    "refusing",
  );

  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: { [LABEL_DEFINITION]: "test-tunnel" },
  });
  fake.networks.set("swamp-vpn-test-tunnel", {
    subnet: "198.18.40.0/28",
    labels: { [LABEL_DEFINITION]: "test-tunnel" },
  });
  const down = await downTunnel(config(), deps(fake));
  assertEquals(down.subnet, "198.18.40.0/28");
  assertEquals(fake.containers.size, 0);
  assertEquals(fake.networks.size, 0);
});

Deno.test("diagnosticLines drops option dumps and secret-bearing lines", () => {
  const lines = diagnosticLines([
    "2026-01-01 00:00:00 us=1   auth_user_pass_file = '/run/vpn/auth'",
    "2026-01-01 00:00:01 us=2 AUTH_FAILED",
    "2026-01-01 00:00:02 us=3 AUTH_FAILED,CRV1:R,E:secret-challenge-token",
    "2026-01-01 00:00:03 us=4 Options error: Unrecognized option in /run/vpn/profile.ovpn:19: leaked-secret-line",
    "2026-01-01 00:00:04 us=5 -----BEGIN PRIVATE KEY----- Options error",
    "2026-01-01 00:00:05 us=6 ERROR: <TLS-CRYPT-V2> secret",
  ].join("\n"));
  assertEquals(lines, [
    "AUTH_FAILED",
    "AUTH_FAILED (details redacted)",
    "Options error: Unrecognized option in /run/vpn/profile.ovpn:19 (details redacted)",
  ]);
  assert(!lines.join("\n").includes("secret-challenge-token"));
  assert(!lines.join("\n").includes("leaked-secret-line"));
});

Deno.test("credentials stay out of configHash but change secretsHash", async () => {
  const base = config({
    profile: PROFILE + "\nauth-user-pass",
    username: "alice",
    password: "pw1",
    socks: {
      port: 11080,
      bindAddress: "127.0.0.1",
      username: "s1",
      password: "sp1",
    },
  });
  const p1 = await buildPlan(base, "img:1", "198.18.40.0/28");
  const p2 = await buildPlan(
    { ...base, password: "pw2" },
    "img:1",
    "198.18.40.0/28",
  );
  const p3 = await buildPlan(
    { ...base, socks: { ...base.socks!, password: "sp2" } },
    "img:1",
    "198.18.40.0/28",
  );
  assertEquals(p1.configHash, p2.configHash);
  assertEquals(p1.configHash, p3.configHash);
  assert(p1.secretsHash !== p2.secretsHash);
  assert(p1.secretsHash !== p3.secretsHash);
});

Deno.test("ensure recreates a connected tunnel when credentials rotate", async () => {
  const fake = new FakeDocker();
  const cfg = config({
    profile: PROFILE + "\nauth-user-pass",
    username: "alice",
    password: "new-password",
  });
  const { imageTag } = await import("./image.ts");
  const plan = await buildPlan(cfg, await imageTag(), "198.18.40.0/28");
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: {
      [LABEL_DEFINITION]: "test-tunnel",
      [LABEL_CONFIG_HASH]: plan.configHash,
    },
  });
  fake.files.set("/run/vpn/secrets.sha256", "old-hash\n");
  const record = await ensureTunnel(cfg, deps(fake));
  assertEquals(record.reused, false);
  assert(fake.calls.some((c) => c.args[0] === "rm"));
  assertEquals(
    fake.files.get("/run/vpn/secrets.sha256"),
    `${plan.secretsHash}\n`,
  );
  const run = fake.calls.find((c) => c.args[0] === "run")!.args.join(" ");
  assert(!run.includes(plan.secretsHash), "secrets hash never in a label");
});

Deno.test("ensure and down refuse a same-named tunnel owned by another definition", async () => {
  const fake = new FakeDocker();
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: {
      [LABEL_DEFINITION]: "test-tunnel",
      [LABEL_OWNER]: "other-repo-definition-id",
    },
  });
  const mine = config({ definitionId: "my-definition-id" });
  await assertRejects(
    () => ensureTunnel(mine, deps(fake)),
    Error,
    "not managed",
  );
  await assertRejects(() => downTunnel(mine, deps(fake)), Error, "refusing");
  assertEquals(fake.containers.size, 1);
});

Deno.test("ensure labels new containers and networks with the definition ID", async () => {
  const fake = new FakeDocker();
  await ensureTunnel(config({ definitionId: "my-definition-id" }), deps(fake));
  assertEquals(
    fake.containers.get("swamp-vpn-test-tunnel")?.labels[LABEL_OWNER],
    "my-definition-id",
  );
  assertEquals(
    fake.networks.get("swamp-vpn-test-tunnel")?.labels[LABEL_OWNER],
    "my-definition-id",
  );
});

Deno.test("a timed-out exec is stopped inside Docker and reported", async () => {
  const fake = new FakeDocker();
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: { [LABEL_DEFINITION]: "test-tunnel" },
  });
  fake.timeoutCommand = "sleep";

  const inContainer = await execInTunnel(config(), deps(fake), {
    command: ["sleep", "99"],
    timeoutSeconds: 1,
  });
  assertEquals(inContainer.timedOut, true);
  assertEquals(inContainer.stdout, "partial");
  assert(
    fake.calls.some((c) =>
      c.args.join(" ") === "exec swamp-vpn-test-tunnel vpn-kill-exec"
    ),
    "kills the command left running in the container",
  );

  const sidecar = await execInTunnel(config(), deps(fake), {
    command: ["sleep", "99"],
    image: "example/tools",
    timeoutSeconds: 1,
  });
  assertEquals(sidecar.timedOut, true);
  assert(
    fake.calls.some((c) =>
      c.args[0] === "rm" && c.args[2].startsWith("swamp-vpn-test-tunnel-exec-")
    ),
    "removes the sidecar container",
  );

  fake.timeoutCommand = null;
  const fine = await execInTunnel(config(), deps(fake), {
    command: ["true"],
    timeoutSeconds: 1,
  });
  assertEquals(fine.timedOut, false);
});

Deno.test("image ships the vpn-kill-exec script", () => {
  assertStringIncludes(IMAGE_FILES["Dockerfile"], "vpn-kill-exec");
  assertStringIncludes(IMAGE_FILES["vpn-kill-exec"], "65534");
});

Deno.test("ensure gives full-tunnel guidance on /0 or /1 pushed routes", async () => {
  const fake = new FakeDocker();
  fake.state = [
    "profile=delivered",
    "openvpn=CONNECTED",
    "vpnaddress=10.9.0.5",
    "connected=2026-01-01T00:00:00Z",
    "route_network_1=0.0.0.0",
    "route_netmask_1=128.0.0.0",
    "route_network_2=128.0.0.0",
    "route_netmask_2=128.0.0.0",
  ].join("\n");
  const err = await assertRejects(
    () => ensureTunnel(config({ forwards: [], targets: [] }), deps(fake)),
    Error,
    "pull-filter ignore redirect-gateway",
  );
  assert(!err.message.includes("Set a different network.subnet"));
  assertEquals(fake.containers.size, 0);
  assertEquals(fake.networks.size, 0);
});

Deno.test("ensure cleans up container and newly created network when secret delivery fails", async () => {
  const fake = new FakeDocker();
  const baseRunner = fake.runner;
  fake.runner = (args, opts) => {
    if (args[0] === "exec" && opts?.stdin?.includes(SECRET_KEY)) {
      return Promise.resolve({ code: 1, stdout: "", stderr: "write error" });
    }
    return baseRunner(args, opts);
  };
  await assertRejects(
    () => ensureTunnel(config(), deps(fake)),
    Error,
    "could not deliver",
  );
  assertEquals(fake.containers.size, 0);
  assertEquals(fake.networks.size, 0);
});

Deno.test("ensure refuses an unowned network even when the subnet matches", async () => {
  const fake = new FakeDocker();
  fake.networks.set("swamp-vpn-test-tunnel", {
    subnet: "198.18.40.0/28",
    labels: {},
  });
  await assertRejects(
    () => ensureTunnel(config(), deps(fake)),
    Error,
    "not managed by definition",
  );
});

Deno.test("ensure returns empty DNS when dns.mode is off and normalizes subnet", async () => {
  const fake = new FakeDocker();
  fake.state = CONNECTED_STATE +
    "\nforeign_option_1=dhcp-option DNS 10.9.0.2\nforeign_option_2=dhcp-option DOMAIN corp.example.com";
  const cfg = config({
    network: { subnet: "198.18.40.7/28" },
    dns: { mode: "off", servers: [], searchDomains: [] },
  });
  assertEquals(await resolveSubnet(cfg), "198.18.40.0/28");
  const rec = await ensureTunnel(cfg, deps(fake));
  assertEquals(rec.subnet, "198.18.40.0/28");
  assertEquals(rec.dns, []);
  assertEquals(rec.searchDomains, []);
});

Deno.test("username-only identity is scoped by remote endpoint", async () => {
  const noCert = (host: string) =>
    config({
      profile:
        `client\nremote ${host} 1194\nauth-user-pass\n<ca>\nFAKE-CA\n</ca>`,
      username: "alice",
      password: "pw",
    });
  const a = await buildPlan(noCert("192.0.2.10"), "img:1", "198.18.40.0/28");
  const b = await buildPlan(noCert("198.51.100.10"), "img:1", "198.18.40.0/28");
  assert(a.identity !== null && b.identity !== null);
  assert(a.identity !== b.identity);
  assertEquals(a.identityKind, "user");
});

Deno.test("certificate identity is scoped by server", async () => {
  const withRemote = (host: string) =>
    config({ profile: PROFILE.replace("203.0.113.10", host) });
  const a = await buildPlan(
    withRemote("192.0.2.10"),
    "img:1",
    "198.18.40.0/28",
  );
  const b = await buildPlan(
    withRemote("198.51.100.10"),
    "img:1",
    "198.18.40.0/28",
  );
  const c = await buildPlan(
    withRemote("192.0.2.10"),
    "img:1",
    "198.18.41.0/28",
  );
  assertEquals(a.identityKind, "cert");
  assert(a.identity !== null && b.identity !== null);
  assert(a.identity !== b.identity);
  assertEquals(a.identity, c.identity);
});

Deno.test("in-container exec runs as nobody, blocks host env keys, and cleans up failed sidecars", async () => {
  const fake = new FakeDocker();
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: { [LABEL_DEFINITION]: "test-tunnel" },
  });

  await execInTunnel(config(), deps(fake), {
    command: ["id"],
    timeoutSeconds: 5,
  });
  const execCall = fake.calls.find((c) =>
    c.args[0] === "exec" && c.args.includes("id")
  )!;
  assertEquals(execCall.args.slice(0, 4), [
    "exec",
    "-u",
    "nobody",
    "swamp-vpn-test-tunnel",
  ]);

  await assertRejects(
    () =>
      execInTunnel(config(), deps(fake), {
        command: ["env"],
        env: { DOCKER_HOST: "tcp://192.0.2.99:2375" },
        timeoutSeconds: 5,
      }),
    Error,
    "reserved",
  );

  const removed: string[] = [];
  const failRunner: DockerRunner = (args, opts) => {
    if (args[0] === "run" && args[1] === "--rm") {
      return Promise.reject(new DOMException("Timed out", "TimeoutError"));
    }
    if (args[0] === "rm") {
      removed.push(args[2]);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    return fake.runner(args, opts);
  };
  await assertRejects(
    () =>
      execInTunnel(config(), {
        docker: new Docker(failRunner),
        logger,
      }, {
        command: ["sleep", "99"],
        image: "example/tools",
        timeoutSeconds: 1,
      }),
  );
  assertEquals(removed.length, 1);
  assertStringIncludes(removed[0], "swamp-vpn-test-tunnel-exec-");
});

Deno.test("Docker inspect throws on daemon errors instead of returning null", async () => {
  const broken = new Docker(() =>
    Promise.resolve({
      code: 1,
      stdout: "",
      stderr: "Cannot connect to the Docker daemon",
    })
  );
  await assertRejects(
    () => broken.inspectContainer("swamp-vpn-test-tunnel"),
    DockerError,
    "container inspect",
  );
  await assertRejects(
    () => broken.inspectNetwork("swamp-vpn-test-tunnel"),
    DockerError,
    "network inspect",
  );
  await assertRejects(
    () => broken.imageExists("swamp-vpn-tunnel:abc"),
    DockerError,
    "image inspect",
  );
});

Deno.test("embedded entrypoint puts --setenv after --config and deletes socks credentials", () => {
  const ep = IMAGE_FILES["vpn-entrypoint"];
  assertStringIncludes(ep, 'exec openvpn --config "$RUN/profile.ovpn" "$@"');
  assertStringIncludes(ep, 'rm -f "$RUN/socks"');
});

Deno.test("image validation rejects Docker flags and accepts valid image references", async () => {
  for (const bad of ["--privileged", "-v", "alpine sh", "alpine\n--rm", ""]) {
    assertStringIncludes(
      validateConfig(config({ image: bad }), "198.18.40.0/28").join(),
      "not a valid Docker image reference",
    );
  }
  for (
    const good of [
      "alpine",
      "alpine:3.22",
      "ghcr.io/org/tools:v1.2.3",
      "localhost:5000/my_repo/sub-path@sha256:0123456789abcdef",
    ]
  ) {
    assertEquals(
      validateConfig(config({ image: good }), "198.18.40.0/28"),
      [],
    );
  }

  const fake = new FakeDocker();
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: { [LABEL_DEFINITION]: "test-tunnel" },
  });
  await assertRejects(
    () =>
      execInTunnel(config(), deps(fake), {
        command: ["alpine", "id"],
        image: "--privileged",
        timeoutSeconds: 5,
      }),
    Error,
    "not a valid Docker image reference",
  );
  assertEquals(fake.calls.length, 0);
});

Deno.test("status and exec refuse containers not owned by the definition", async () => {
  const fake = new FakeDocker();
  fake.containers.set("swamp-vpn-test-tunnel", {
    running: true,
    status: "running",
    labels: {
      [LABEL_DEFINITION]: "test-tunnel",
      [LABEL_OWNER]: "def-other-repo",
    },
  });
  const mine = config({ definitionId: "def-this-repo" });

  await assertRejects(
    () => tunnelStatus(mine, deps(fake), { probeTimeoutSeconds: 3 }),
    Error,
    "not managed by definition",
  );
  await assertRejects(
    () =>
      execInTunnel(mine, deps(fake), { command: ["id"], timeoutSeconds: 5 }),
    Error,
    "not managed by definition",
  );
  assert(!fake.calls.some((c) => c.args[0] === "exec"));
});
