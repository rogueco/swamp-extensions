/**
 * @rogueco/vpn-tunnel — reach hosts behind an OpenVPN VPN from swamp.
 *
 * One model instance is one named tunnel for one VPN profile. The profile
 * and any username/password come from a swamp vault at run time, via
 * `${{ vault.get(<vault>, <key>) }}` in the definition. They are never logged
 * and never written into resource data.
 */

import { z } from "npm:zod@4.3.6";
import { Docker } from "./_lib/docker.ts";
import {
  type Deps,
  downTunnel,
  ensureTunnel,
  execInTunnel,
  type Logger,
  resolveSubnet,
  type TunnelConfig,
  tunnelStatus,
  validateConfig,
} from "./_lib/tunnel.ts";
import { ProfileError, sanitizeProfile } from "./_lib/profile.ts";
import { AUTH_FILE } from "./_lib/image.ts";

const PortSchema = z.number().int().min(1).max(65535);

const ForwardSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).optional().describe(
    "Name for this forward in the tunnel record (default forward-N)",
  ),
  localPort: PortSchema.describe("Port to listen on, on the Docker host"),
  remoteHost: z.string().min(1).describe(
    "Host behind the VPN (IPv4 address, or a name the VPN's DNS resolves)",
  ),
  remotePort: PortSchema.describe("Port on the remote host"),
  bindAddress: z.string().default("127.0.0.1").describe(
    "Host address to bind; 127.0.0.1 by default. Use e.g. a Tailscale IP to share the forward.",
  ),
});

const TargetSchema = z.object({
  name: z.string().optional().describe(
    "Label for the probe (default target-N)",
  ),
  host: z.string().min(1).describe("Host behind the VPN to probe"),
  port: PortSchema.describe("TCP port to probe"),
});

const GlobalArgsSchema = z.object({
  driver: z.enum(["container"]).default("container").describe(
    "How the tunnel runs. 'container': OpenVPN 2.6 in Docker (needs NET_ADMIN and /dev/net/tun).",
  ),
  profile: z.string().min(1).meta({ sensitive: true }).describe(
    "Contents of the .ovpn profile. Supply it from a vault: ${{ vault.get(<vault>, <key>) }}",
  ),
  username: z.string().min(1).meta({ sensitive: true }).optional().describe(
    "VPN username, for profiles that use auth-user-pass. From a vault.",
  ),
  password: z.string().min(1).meta({ sensitive: true }).optional().describe(
    "VPN password, for profiles that use auth-user-pass. From a vault.",
  ),
  remoteCertTls: z.boolean().default(true).describe(
    "Add 'remote-cert-tls server' (verify the server certificate's key usage). Set false only for servers whose certificate lacks it.",
  ),
  tlsCompat: z.enum(["default", "legacy-provider", "seclevel0"]).default(
    "default",
  )
    .describe(
      "Workarounds for old servers OpenSSL 3 rejects: load the legacy provider, or 'tls-cipher DEFAULT:@SECLEVEL=0'.",
    ),
  extraDirectives: z.array(z.string()).default([]).describe(
    "Extra OpenVPN directives appended to the profile (scripts, management and file references are refused).",
  ),
  network: z.object({
    name: z.string().optional().describe(
      "Docker network name (default: the container name)",
    ),
    subnet: z.string().optional().describe(
      "IPv4 CIDR for the tunnel's Docker network (/16 to /29). Default: a /28 in 198.18.0.0/15 derived from the definition name. Must not overlap any pushed route.",
    ),
  }).default({}).describe("The tunnel container's own Docker network"),
  forwards: z.array(ForwardSchema).default([]).describe(
    "Local port forwards to hosts behind the VPN",
  ),
  socks: z.object({
    port: PortSchema.describe("Port for the SOCKS5 proxy on the Docker host"),
    bindAddress: z.string().default("127.0.0.1").describe(
      "Host address to bind",
    ),
    username: z.string().min(1).meta({ sensitive: true }).optional().describe(
      "Optional SOCKS username (from a vault)",
    ),
    password: z.string().min(1).meta({ sensitive: true }).optional().describe(
      "Optional SOCKS password (from a vault)",
    ),
  }).optional().describe("Run a SOCKS5 proxy that egresses through the tunnel"),
  dns: z.object({
    mode: z.enum(["pushed", "custom", "off"]).default("pushed").describe(
      "Inside the tunnel: use DNS servers the VPN pushes, the servers listed here, or leave Docker's DNS",
    ),
    servers: z.array(z.string()).default([]).describe(
      "DNS servers for mode 'custom'",
    ),
    searchDomains: z.array(z.string()).default([]).describe(
      "Search domains for mode 'custom'",
    ),
  }).default({ mode: "pushed", servers: [], searchDomains: [] }).describe(
    "Name resolution inside the tunnel (affects forwards, SOCKS and exec by hostname)",
  ),
  targets: z.array(TargetSchema).default([]).describe(
    "host:port pairs the status method probes over TCP (ICMP is not used)",
  ),
  image: z.string().optional().describe(
    "Use this image instead of building the bundled one (it must provide the same entrypoint and scripts)",
  ),
  containerName: z.string().optional().describe(
    "Docker container name (default swamp-vpn-<definition name>)",
  ),
  connectTimeoutSeconds: z.number().int().min(5).max(600).default(60).describe(
    "How long ensure waits for the tunnel to connect",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const RouteSchema = z.object({
  network: z.string().describe("Pushed route as a CIDR"),
  gateway: z.string().nullable().describe("Route gateway, if pushed"),
});

const TunnelSchema = z.object({
  state: z.enum(["up", "down"]).describe("Whether the tunnel is up"),
  driver: z.literal("container").describe("Driver that runs the tunnel"),
  containerName: z.string().describe("Docker container name"),
  networkName: z.string().describe("Docker network name"),
  subnet: z.string().nullable().describe("Docker network subnet"),
  image: z.string().nullable().describe("Image the container runs"),
  reused: z.boolean().describe(
    "True when ensure found the tunnel already connected",
  ),
  vpnAddress: z.string().nullable().describe("Address the VPN assigned"),
  vpnNetwork: z.string().nullable().describe("Tunnel subnet, when pushed"),
  routes: z.array(RouteSchema).describe("Routes the server pushed"),
  dns: z.array(z.string()).describe("DNS servers in use inside the tunnel"),
  searchDomains: z.array(z.string()).describe("DNS search domains in use"),
  forwards: z.array(z.object({
    name: z.string(),
    bindAddress: z.string(),
    localPort: z.number(),
    remoteHost: z.string(),
    remotePort: z.number(),
  })).describe("Active port forwards"),
  socks: z.object({
    bindAddress: z.string(),
    port: z.number(),
    authenticated: z.boolean(),
  }).nullable().describe("SOCKS5 proxy endpoint, if enabled"),
  profileAdjustments: z.array(z.string()).describe(
    "Profile directives the cleanup removed or replaced (names only)",
  ),
  configHash: z.string().nullable().describe(
    "Hash of the tunnel configuration",
  ),
  updatedAt: z.string().describe("When this record was written"),
});

const StatusSchema = z.object({
  state: z.enum([
    "up",
    "connecting",
    "waiting-for-profile",
    "stopped",
    "absent",
  ])
    .describe("Tunnel state"),
  containerName: z.string().describe("Docker container name"),
  containerStatus: z.string().describe(
    "Docker's container status, or 'absent'",
  ),
  openvpnState: z.string().nullable().describe(
    "OpenVPN management state (CONNECTED, RECONNECTING, ...)",
  ),
  vpnAddress: z.string().nullable().describe("Address the VPN assigned"),
  connectedAt: z.string().nullable().describe(
    "When routes were last installed",
  ),
  routes: z.array(z.string()).describe("Pushed routes (CIDR)"),
  probes: z.array(z.object({
    name: z.string(),
    host: z.string(),
    port: z.number(),
    result: z.enum(["open", "refused", "timeout", "dns", "error", "skipped"]),
    latencyMs: z.number().nullable(),
  })).describe("TCP probe results"),
  reachable: z.number().describe("Number of probes that connected"),
  checkedAt: z.string().describe("When the status was taken"),
});

const ExecSchema = z.object({
  command: z.array(z.string()).describe("Command that ran"),
  image: z.string().nullable().describe(
    "Image, when run in a sidecar container",
  ),
  exitCode: z.number().describe("Exit code"),
  stdout: z.string().describe("Standard output (first 64 KiB)"),
  stderr: z.string().describe("Standard error (first 64 KiB)"),
  stdoutTruncated: z.boolean().describe("True when stdout was cut at 64 KiB"),
  stderrTruncated: z.boolean().describe("True when stderr was cut at 64 KiB"),
  timedOut: z.boolean().describe(
    "True when the command was killed after timeoutSeconds",
  ),
  durationMs: z.number().describe("Wall-clock duration"),
  ranAt: z.string().describe("When the command started"),
});

const StatusArgsSchema = z.object({
  targets: z.array(TargetSchema).optional().describe(
    "Probe these instead of the definition's targets",
  ),
  probeTimeoutSeconds: z.number().int().min(1).max(60).default(3).describe(
    "Per-probe TCP connect timeout",
  ),
});

const ExecArgsSchema = z.object({
  command: z.array(z.string()).min(1).describe(
    "Command and arguments (argv form, no shell unless you pass one)",
  ),
  image: z.string().optional().describe(
    "Run in a throwaway container from this image sharing the tunnel's network, instead of in the tunnel container",
  ),
  stdin: z.string().meta({ data: true }).optional().describe(
    "Text piped to the command's stdin",
  ),
  env: z.record(z.string(), z.string().meta({ sensitive: true })).default({})
    .describe(
      "Environment for the command; values may come from a vault",
    ),
  timeoutSeconds: z.number().int().min(1).max(3600).default(120).describe(
    "Kill the command after this long",
  ),
  allowNonZeroExit: z.boolean().default(false).describe(
    "Record a non-zero exit instead of failing the method",
  ),
});

type MethodContext = {
  globalArgs: GlobalArgs;
  definition: { id?: string; name: string };
  logger: Logger;
  signal?: AbortSignal;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

function toConfig(
  args: GlobalArgs,
  definitionName: string,
  definitionId?: string,
): TunnelConfig {
  return {
    definitionName,
    definitionId,
    profile: args.profile,
    username: args.username,
    password: args.password,
    remoteCertTls: args.remoteCertTls,
    tlsCompat: args.tlsCompat,
    extraDirectives: args.extraDirectives,
    network: args.network,
    forwards: args.forwards,
    socks: args.socks,
    dns: args.dns,
    targets: args.targets,
    image: args.image,
    containerName: args.containerName,
    connectTimeoutSeconds: args.connectTimeoutSeconds,
  };
}

function deps(context: MethodContext): Deps {
  return {
    docker: new Docker(undefined, context.signal),
    logger: context.logger,
  };
}

/** The model: one tunnel per definition. */
export const model = {
  type: "@rogueco/vpn-tunnel",
  version: "2026.12.10.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    tunnel: {
      description:
        "Tunnel state, pushed routes and local endpoints (no secrets)",
      schema: TunnelSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    status: {
      description: "Tunnel state and TCP reachability of declared targets",
      schema: StatusSchema,
      lifetime: "7d",
      garbageCollection: 50,
    },
    exec: {
      description: "Result of the last command run inside the tunnel",
      schema: ExecSchema,
      lifetime: "7d",
      garbageCollection: 20,
    },
  },
  checks: {
    "docker-available": {
      description: "The Docker daemon is reachable",
      labels: ["live"],
      appliesTo: ["ensure", "exec", "down"],
      execute: async (_context: unknown) => {
        try {
          await new Docker().serverVersion();
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [`Docker is not reachable: ${(err as Error).message}`],
          };
        }
      },
    },
    "profile-valid": {
      description:
        "The tunnel configuration and VPN profile are valid for headless use",
      labels: ["policy"],
      appliesTo: ["ensure"],
      execute: async (
        context: { globalArgs: GlobalArgs; definition?: { name: string } },
      ) => {
        const a = context.globalArgs;
        const cfg = toConfig(a, context.definition?.name ?? "tunnel");
        const subnet = await resolveSubnet(cfg);
        const errors = validateConfig(cfg, subnet);
        try {
          await sanitizeProfile(a.profile, {
            remoteCertTls: a.remoteCertTls,
            tlsCompat: a.tlsCompat,
            authFilePath: AUTH_FILE,
            hasCredentials: a.username !== undefined &&
              a.password !== undefined,
            extraDirectives: a.extraDirectives,
          });
        } catch (err) {
          if (err instanceof ProfileError) {
            errors.push(err.message);
          } else {
            throw err;
          }
        }
        return errors.length === 0 ? { pass: true } : { pass: false, errors };
      },
    },
  },
  methods: {
    ensure: {
      description:
        "Bring the tunnel up, or reuse it when it is already connected with the same configuration. Idempotent.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: MethodContext) => {
        context.logger.info("Ensuring tunnel for {definition}", {
          definition: context.definition.name,
        });
        const record = await ensureTunnel(
          toConfig(
            context.globalArgs,
            context.definition.name,
            context.definition.id,
          ),
          deps(context),
        );
        const handle = await context.writeResource("tunnel", "tunnel", record);
        return { dataHandles: [handle] };
      },
    },
    status: {
      description:
        "Report the tunnel's state and probe the declared host:port targets over TCP from inside the tunnel.",
      kind: "read",
      arguments: StatusArgsSchema,
      execute: async (
        args: z.infer<typeof StatusArgsSchema>,
        context: MethodContext,
      ) => {
        context.logger.info("Checking tunnel status for {definition}", {
          definition: context.definition.name,
        });
        const record = await tunnelStatus(
          toConfig(
            context.globalArgs,
            context.definition.name,
            context.definition.id,
          ),
          deps(context),
          {
            targets: args.targets,
            probeTimeoutSeconds: args.probeTimeoutSeconds,
          },
        );
        context.logger.info(
          "Tunnel is {state}; {reachable} of {total} targets reachable",
          {
            state: record.state,
            reachable: record.reachable,
            total: record.probes.length,
          },
        );
        const handle = await context.writeResource("status", "status", record);
        return { dataHandles: [handle] };
      },
    },
    exec: {
      description:
        "Run a command inside the tunnel's network: in the tunnel container, or in a throwaway container from `image` that shares its network.",
      arguments: ExecArgsSchema,
      execute: async (
        args: z.infer<typeof ExecArgsSchema>,
        context: MethodContext,
      ) => {
        context.logger.info("Running a command in tunnel {definition}", {
          definition: context.definition.name,
        });
        const record = await execInTunnel(
          toConfig(
            context.globalArgs,
            context.definition.name,
            context.definition.id,
          ),
          deps(context),
          {
            command: args.command,
            image: args.image,
            stdin: args.stdin,
            env: args.env,
            timeoutSeconds: args.timeoutSeconds,
          },
        );
        const handle = await context.writeResource("exec", "exec", record);
        context.logger.info("Command exited {code} after {ms} ms", {
          code: record.exitCode,
          ms: record.durationMs,
        });
        if (record.timedOut) {
          throw new Error(
            `command timed out after ${args.timeoutSeconds}s and was stopped; partial output is recorded in the exec resource`,
          );
        }
        if (record.exitCode !== 0 && !args.allowNonZeroExit) {
          throw new Error(
            `command exited ${record.exitCode}; output is recorded in the exec resource (pass allowNonZeroExit to accept)`,
          );
        }
        return { dataHandles: [handle] };
      },
    },
    down: {
      description:
        "Disconnect: remove the tunnel container and its network. Idempotent.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: MethodContext) => {
        context.logger.info("Taking tunnel {definition} down", {
          definition: context.definition.name,
        });
        const record = await downTunnel(
          toConfig(
            context.globalArgs,
            context.definition.name,
            context.definition.id,
          ),
          deps(context),
        );
        const handle = await context.writeResource("tunnel", "tunnel", record);
        return { dataHandles: [handle] };
      },
    },
  },
};
