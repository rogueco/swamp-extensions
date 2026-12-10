/**
 * Tunnel lifecycle for the "container" driver: one Docker container per
 * tunnel, on its own bridge network, running OpenVPN 2.6.
 *
 * Secrets (profile text, username/password, SOCKS credentials) reach the
 * container only through `docker exec -i` stdin into a 0700 tmpfs. They are
 * never put in command arguments, container environment, labels, logs or the
 * records this module returns.
 */

import { Docker } from "./docker.ts";
import { AUTH_FILE, IMAGE_FILES, imageTag, RUN_DIR } from "./image.ts";
import {
  contains,
  defaultSubnetFor,
  formatCidr,
  isFullTunnelRoute,
  overlappingPushedNetworks,
  parseCidr,
  parseIpv4,
  parsePushedEnv,
  type PushedSettings,
} from "./net.ts";
import { ProfileError, sanitizeProfile, type TlsCompat } from "./profile.ts";

/** Docker label naming the swamp definition that owns a container or network. */
export const LABEL_DEFINITION = "swamp.vpn-tunnel.definition";
/** Docker label holding a hash of the container's configuration. */
export const LABEL_CONFIG_HASH = "swamp.vpn-tunnel.config-hash";
/**
 * Docker label holding the swamp definition's ID. The definition name alone is
 * not unique across repositories on one machine.
 */
export const LABEL_OWNER = "swamp.vpn-tunnel.owner";
/** Docker label holding the SHA-256 of the client certificate (or username) and the server endpoints. */
export const LABEL_IDENTITY = "swamp.vpn-tunnel.identity";

/** A local port forwarded to a host:port behind the VPN. */
export interface ForwardConfig {
  name?: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  bindAddress: string;
}

/** A host:port that `status` probes over TCP. */
export interface TargetConfig {
  name?: string;
  host: string;
  port: number;
}

/** Everything the tunnel needs; mirrors the behavior's global arguments. */
export interface TunnelConfig {
  definitionName: string;
  /** The definition's stable ID, when swamp provides one. */
  definitionId?: string;
  profile: string;
  username?: string;
  password?: string;
  remoteCertTls: boolean;
  tlsCompat: TlsCompat;
  extraDirectives: string[];
  network: { name?: string; subnet?: string };
  forwards: ForwardConfig[];
  socks?: {
    port: number;
    bindAddress: string;
    username?: string;
    password?: string;
  };
  dns: {
    mode: "pushed" | "custom" | "off";
    servers: string[];
    searchDomains: string[];
  };
  targets: TargetConfig[];
  image?: string;
  containerName?: string;
  connectTimeoutSeconds: number;
}

/** Minimal logger surface (LogTape-compatible). */
export interface Logger {
  info(message: string, props?: Record<string, unknown>): void;
  warning(message: string, props?: Record<string, unknown>): void;
  debug(message: string, props?: Record<string, unknown>): void;
}

/** Injected dependencies. */
export interface Deps {
  docker: Docker;
  logger: Logger;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Build the image from a context directory (overridable in tests). */
  buildImage?: (docker: Docker, tag: string) => Promise<void>;
}

/** Record written by `ensure` and `down`. Holds no secrets. */
export interface TunnelRecord {
  [key: string]: unknown;
  state: "up" | "down";
  driver: "container";
  containerName: string;
  networkName: string;
  subnet: string | null;
  image: string | null;
  reused: boolean;
  vpnAddress: string | null;
  vpnNetwork: string | null;
  routes: Array<{ network: string; gateway: string | null }>;
  dns: string[];
  searchDomains: string[];
  forwards: Array<{
    name: string;
    bindAddress: string;
    localPort: number;
    remoteHost: string;
    remotePort: number;
  }>;
  socks: { bindAddress: string; port: number; authenticated: boolean } | null;
  profileAdjustments: string[];
  configHash: string | null;
  updatedAt: string;
}

/** One TCP probe result. */
export interface ProbeResult {
  name: string;
  host: string;
  port: number;
  result: "open" | "refused" | "timeout" | "dns" | "error" | "skipped";
  latencyMs: number | null;
}

/** Record written by `status`. */
export interface StatusRecord {
  [key: string]: unknown;
  state: "up" | "connecting" | "waiting-for-profile" | "stopped" | "absent";
  containerName: string;
  containerStatus: string;
  openvpnState: string | null;
  vpnAddress: string | null;
  connectedAt: string | null;
  routes: string[];
  probes: ProbeResult[];
  reachable: number;
  checkedAt: string;
}

/** Record written by `exec`. */
export interface ExecRecord {
  [key: string]: unknown;
  command: string[];
  image: string | null;
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  durationMs: number;
  ranAt: string;
}

const HOSTNAME =
  /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const DOCKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const DOCKER_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,511}$/;
const SOCKS_CONTAINER_PORT = 1080;
const FORWARD_PORT_BASE = 10000;
const OUTPUT_LIMIT = 64 * 1024;
const SECRETS_HASH_FILE = `${RUN_DIR}/secrets.sha256`;
const REUSE_PROBE_TIMEOUT_SECONDS = 5;

/**
 * True when Docker labels say this definition owns the object. Objects made
 * before the owner label existed are matched on the definition name alone.
 */
export function ownedBy(
  labels: Record<string, string>,
  cfg: TunnelConfig,
): boolean {
  if (labels[LABEL_DEFINITION] !== cfg.definitionName) return false;
  const owner = labels[LABEL_OWNER];
  return owner === undefined || cfg.definitionId === undefined ||
    owner === cfg.definitionId;
}

function ownerLabels(cfg: TunnelConfig): Record<string, string> {
  const labels: Record<string, string> = {
    [LABEL_DEFINITION]: cfg.definitionName,
  };
  if (cfg.definitionId) labels[LABEL_OWNER] = cfg.definitionId;
  return labels;
}

function isHostOrIp(value: string): boolean {
  return parseIpv4(value) !== null || HOSTNAME.test(value);
}

/** Lowercase, Docker-safe slug of a definition name. */
export function slug(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(
    /^[^a-z0-9]+/,
    "",
  ).slice(0, 100);
  return s || "tunnel";
}

/** Container and network names for a definition. */
export function resolveNames(cfg: TunnelConfig): {
  containerName: string;
  networkName: string;
} {
  const containerName = cfg.containerName ??
    `swamp-vpn-${slug(cfg.definitionName)}`;
  return { containerName, networkName: cfg.network.name ?? containerName };
}

/** The subnet the tunnel's Docker network uses (configured or derived). */
export async function resolveSubnet(cfg: TunnelConfig): Promise<string> {
  if (!cfg.network.subnet) return await defaultSubnetFor(cfg.definitionName);
  const parsed = parseCidr(cfg.network.subnet);
  return parsed ? formatCidr(parsed) : cfg.network.subnet;
}

/**
 * Check the non-secret configuration. Returns human-readable problems; an
 * empty list means valid.
 */
export function validateConfig(cfg: TunnelConfig, subnet: string): string[] {
  const errors: string[] = [];
  const { containerName, networkName } = resolveNames(cfg);
  if (!DOCKER_NAME.test(containerName)) {
    errors.push(`containerName "${containerName}" is not a valid Docker name`);
  }
  if (!DOCKER_NAME.test(networkName)) {
    errors.push(`network.name "${networkName}" is not a valid Docker name`);
  }
  if (cfg.image !== undefined && !DOCKER_IMAGE.test(cfg.image)) {
    errors.push(`image "${cfg.image}" is not a valid Docker image reference`);
  }
  const net = parseCidr(subnet);
  if (!net) errors.push(`network.subnet "${subnet}" is not an IPv4 CIDR`);
  else if (net.prefix < 16 || net.prefix > 29) {
    errors.push(`network.subnet "${subnet}" must be between /16 and /29`);
  }

  const bound = new Set<string>();
  const claim = (bind: string, port: number, what: string) => {
    const key = `${bind}:${port}`;
    if (bound.has(key)) {
      errors.push(`${what}: ${key} is already used by another forward`);
    }
    bound.add(key);
  };
  const checkBind = (bind: string, what: string) => {
    if (parseIpv4(bind) === null) {
      errors.push(`${what}: bindAddress "${bind}" must be an IPv4 address`);
    }
  };
  const checkRemote = (host: string, what: string) => {
    if (!isHostOrIp(host)) {
      errors.push(`${what}: "${host}" is not a hostname or IPv4 address`);
      return;
    }
    const ip = parseIpv4(host);
    if (net && ip !== null && contains(net, ip)) {
      errors.push(
        `${what}: ${host} is inside the tunnel's Docker network ${subnet}; set a different network.subnet`,
      );
    }
  };

  const names = new Set<string>();
  cfg.forwards.forEach((f, i) => {
    const what = `forwards[${i}]`;
    checkBind(f.bindAddress, what);
    checkRemote(f.remoteHost, what);
    claim(f.bindAddress, f.localPort, what);
    const name = forwardName(f, i);
    if (names.has(name)) {
      errors.push(`${what}: duplicate forward name "${name}"`);
    }
    names.add(name);
  });
  if (cfg.socks) {
    checkBind(cfg.socks.bindAddress, "socks");
    claim(cfg.socks.bindAddress, cfg.socks.port, "socks");
    const u = cfg.socks.username;
    const p = cfg.socks.password;
    if ((u === undefined) !== (p === undefined)) {
      errors.push("socks: give both username and password, or neither");
    }
    if ((u && /[\r\n]/.test(u)) || (p && /[\r\n]/.test(p))) {
      errors.push("socks: username and password may not contain newlines");
    }
  }
  cfg.targets.forEach((t, i) => checkRemote(t.host, `targets[${i}]`));
  if (cfg.dns.mode === "custom" && cfg.dns.servers.length === 0) {
    errors.push('dns: mode "custom" needs at least one server');
  }
  cfg.dns.servers.forEach((s, i) => {
    if (parseIpv4(s) === null) {
      errors.push(`dns.servers[${i}] must be an IPv4 address`);
    }
  });
  cfg.dns.searchDomains.forEach((d, i) => {
    if (!HOSTNAME.test(d)) {
      errors.push(`dns.searchDomains[${i}] is not a domain`);
    }
  });
  if ((cfg.username === undefined) !== (cfg.password === undefined)) {
    errors.push("give both username and password, or neither");
  }
  if (
    (cfg.username && /[\r\n]/.test(cfg.username)) ||
    (cfg.password && /[\r\n]/.test(cfg.password))
  ) {
    errors.push("username and password may not contain newlines");
  }
  return errors;
}

function forwardName(f: ForwardConfig, index: number): string {
  return f.name ?? `forward-${index + 1}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest)).map((b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

/** The resolved, non-secret plan for the tunnel container. */
export interface Plan {
  containerName: string;
  networkName: string;
  subnet: string;
  image: string;
  /** Hash of the non-secret configuration; stored in a label and the record. */
  configHash: string;
  /**
   * Hash of the credentials. Kept only in the container's root-only tmpfs,
   * never in a label or record, where a weak password could be brute-forced.
   */
  secretsHash: string;
  identity: string | null;
  identityKind: "cert" | "user" | null;
  needsCredentials: boolean;
  runArgs: string[];
  profileText: string;
  profileAdjustments: string[];
}

/** Clean the profile and work out the container's run arguments. */
export async function buildPlan(
  cfg: TunnelConfig,
  image: string,
  subnet: string,
): Promise<Plan> {
  const sanitized = await sanitizeProfile(cfg.profile, {
    remoteCertTls: cfg.remoteCertTls,
    tlsCompat: cfg.tlsCompat,
    authFilePath: AUTH_FILE,
    hasCredentials: cfg.username !== undefined && cfg.password !== undefined,
    extraDirectives: cfg.extraDirectives,
  });
  const { containerName, networkName } = resolveNames(cfg);

  const forwardSpecs = cfg.forwards.map((f, i) =>
    `${FORWARD_PORT_BASE + i},${f.remoteHost},${f.remotePort}`
  );
  const servers = sanitized.remotes.join(",");
  const identity = sanitized.certFingerprint
    ? await sha256Hex(`cert:${sanitized.certFingerprint}@${servers}`)
    : cfg.username
    ? await sha256Hex(`user:${cfg.username}@${servers}`)
    : null;
  const identityKind: "cert" | "user" | null = sanitized.certFingerprint
    ? "cert"
    : cfg.username
    ? "user"
    : null;
  const configHash = (await sha256Hex(JSON.stringify({
    v: 3,
    profile: sanitized.text,
    image,
    subnet,
    networkName,
    forwards: cfg.forwards.map((
      f,
    ) => [f.bindAddress, f.localPort, f.remoteHost, f.remotePort]),
    socks: cfg.socks
      ? [
        cfg.socks.bindAddress,
        cfg.socks.port,
        cfg.socks.username !== undefined,
      ]
      : null,
    dns: cfg.dns,
  }))).slice(0, 32);
  const secretsHash = await sha256Hex(JSON.stringify([
    sanitized.needsCredentials ? cfg.username ?? null : null,
    sanitized.needsCredentials ? cfg.password ?? null : null,
    cfg.socks?.username ?? null,
    cfg.socks?.password ?? null,
  ]));

  const labels: Record<string, string> = {
    ...ownerLabels(cfg),
    [LABEL_CONFIG_HASH]: configHash,
  };
  if (identity) labels[LABEL_IDENTITY] = identity;

  const args = [
    "--name",
    containerName,
    "--network",
    networkName,
    "--cap-add",
    "NET_ADMIN",
    "--device",
    "/dev/net/tun",
    "--tmpfs",
    `${RUN_DIR}:rw,mode=0700,size=1048576`,
    "--init",
  ];
  for (const [k, v] of Object.entries(labels)) {
    args.push("--label", `${k}=${v}`);
  }
  const env: Record<string, string> = {
    VPN_FORWARDS: forwardSpecs.join(" "),
    VPN_SOCKS_PORT: cfg.socks ? String(SOCKS_CONTAINER_PORT) : "",
    VPN_DOCKER_SUBNET: subnet,
    VPN_DNS_MODE: cfg.dns.mode,
    VPN_DNS_SERVERS: cfg.dns.servers.join(" "),
    VPN_DNS_SEARCH: cfg.dns.searchDomains.join(" "),
  };
  for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
  cfg.forwards.forEach((f, i) => {
    args.push("-p", `${f.bindAddress}:${f.localPort}:${FORWARD_PORT_BASE + i}`);
  });
  if (cfg.socks) {
    args.push(
      "-p",
      `${cfg.socks.bindAddress}:${cfg.socks.port}:${SOCKS_CONTAINER_PORT}`,
    );
  }
  args.push(image);

  return {
    containerName,
    networkName,
    subnet,
    image,
    configHash,
    secretsHash,
    identity,
    identityKind,
    needsCredentials: sanitized.needsCredentials,
    runArgs: args,
    profileText: sanitized.text,
    profileAdjustments: sanitized.adjustments,
  };
}

/** Parsed output of the in-container `vpn-state` script. */
export interface TunnelState {
  profile: "delivered" | "waiting" | "unknown";
  openvpn: string | null;
  vpnAddress: string | null;
  connectedAt: string | null;
  pushed: PushedSettings;
}

/** Parse the `vpn-state` script's output. */
export function parseState(text: string): TunnelState {
  const get = (key: string): string | null => {
    const line = text.split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
    const value = line?.slice(key.length + 1).trim();
    return value ? value : null;
  };
  const profile = get("profile");
  return {
    profile: profile === "delivered" || profile === "waiting"
      ? profile
      : "unknown",
    openvpn: get("openvpn"),
    vpnAddress: get("vpnaddress"),
    connectedAt: get("connected"),
    pushed: parsePushedEnv(text),
  };
}

async function readState(
  docker: Docker,
  container: string,
): Promise<TunnelState | null> {
  const r = await docker.exec(container, ["vpn-state"], { timeoutMs: 15_000 });
  return r.code === 0 ? parseState(r.stdout) : null;
}

/** The credentials hash delivered with the secrets, or null when absent. */
async function readSecretsHash(
  docker: Docker,
  container: string,
): Promise<string | null> {
  const r = await docker.exec(container, ["cat", SECRETS_HASH_FILE], {
    timeoutMs: 15_000,
  });
  return r.code === 0 ? r.stdout.trim() : null;
}

const INTERESTING =
  /(TLS Error|TLS handshake failed|AUTH_FAILED|VERIFY (KU |EKU )?ERROR|Options error|OpenSSL: error|Cannot resolve|RESOLVE: |VPN_TUNNEL_REFUSED|Exiting due to|ERROR:|Connection reset|Cannot open TUN|Peer Connection Initiated|Initialization Sequence Completed|SIGTERM|SIGUSR1|HMAC authentication failed|unsupported|no shared cipher)/i;
// PUSH_REPLY can carry an auth-token; key/cert blocks, challenge tokens and credentials must never surface.
const UNSAFE =
  /(PUSH_REPLY|PUSH: |auth-token|auth_token|CRV1:|-----BEGIN|-----END|<\/?(key|cert|tls-auth|tls-crypt|tls-crypt-v2|pkcs12|secret|auth-user-pass)>|password|username)/i;

/**
 * Pick the lines of an OpenVPN log that explain a failure, dropping option
 * dumps and redacting or dropping anything that could carry a secret.
 */
export function diagnosticLines(log: string, max = 12): string[] {
  const out: string[] = [];
  for (const raw of log.split(/\r?\n/)) {
    let line = raw.replace(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}( us=\d+)? /,
      "",
    );
    if (line.startsWith(" ") || line.trim() === "") continue;
    line = line.replace(
      /(Options error:.*?profile\.ovpn:\d+).*$/i,
      "$1 (details redacted)",
    );
    line = line.replace(/(AUTH_FAILED),.*$/i, "$1 (details redacted)");
    if (UNSAFE.test(line) || !INTERESTING.test(line)) continue;
    if (out[out.length - 1] !== line) out.push(line);
  }
  return out.slice(-max);
}

async function defaultBuildImage(docker: Docker, tag: string): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-vpn-image-" });
  try {
    for (const [name, content] of Object.entries(IMAGE_FILES)) {
      await Deno.writeTextFile(
        `${dir}/${name}`,
        content.replace(/\r\n/g, "\n"),
      );
    }
    await docker.build(tag, dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

async function deliver(
  docker: Docker,
  container: string,
  path: string,
  content: string,
): Promise<void> {
  const r = await docker.exec(container, [
    "sh",
    "-c",
    `umask 077 && cat > ${path}.tmp && mv ${path}.tmp ${path}`,
  ], { stdin: content, timeoutMs: 30_000 });
  if (r.code !== 0) {
    throw new Error(
      `could not deliver ${
        path.split("/").pop()
      } into ${container} (exit ${r.code}): ${
        r.stderr.trim().split("\n").pop() ?? ""
      }`,
    );
  }
}

/** Bring the tunnel up, or reuse a matching running one. Idempotent. */
export async function ensureTunnel(
  cfg: TunnelConfig,
  deps: Deps,
): Promise<TunnelRecord> {
  const { docker, logger } = deps;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date());

  const subnet = await resolveSubnet(cfg);
  const problems = validateConfig(cfg, subnet);
  if (problems.length > 0) {
    throw new Error(
      `invalid tunnel configuration:\n- ${problems.join("\n- ")}`,
    );
  }

  const image = cfg.image ?? await imageTag();
  const plan = await buildPlan(cfg, image, subnet);
  if (plan.profileAdjustments.length > 0) {
    logger.info("Profile cleanup removed or replaced: {adjustments}", {
      adjustments: plan.profileAdjustments.join(", "),
    });
  }

  if (!cfg.image && !(await docker.imageExists(image))) {
    logger.info("Building tunnel image {image}", { image });
    await (deps.buildImage ?? defaultBuildImage)(docker, image);
  }

  if (plan.identity) {
    const others =
      (await docker.runningWithLabel(LABEL_IDENTITY, plan.identity))
        .filter((n) => n !== plan.containerName);
    if (others.length > 0) {
      const subject = plan.identityKind === "cert"
        ? "client certificate"
        : "VPN username for this server";
      throw new Error(
        `the same ${subject} is already connected by container ${
          others.join(", ")
        }; a second session would kick the first off. Run down on that tunnel first.`,
      );
    }
  }

  let reused = false;
  let needsStart = true;
  let state: TunnelState | null = null;
  const existing = await docker.inspectContainer(plan.containerName);
  if (existing) {
    if (!ownedBy(existing.labels, cfg)) {
      throw new Error(
        `container ${plan.containerName} exists but is not managed by definition "${cfg.definitionName}" (it may belong to a definition of the same name in another repository; set containerName); refusing to touch it`,
      );
    }
    let sameConfig = existing.labels[LABEL_CONFIG_HASH] === plan.configHash;
    let credentialsChanged = false;
    if (existing.running && sameConfig) {
      const delivered = await readSecretsHash(docker, plan.containerName);
      // No hash yet means the container still waits for its secrets.
      if (delivered !== null && delivered !== plan.secretsHash) {
        sameConfig = false;
        credentialsChanged = true;
      }
    }
    if (existing.running && sameConfig) {
      needsStart = false;
      const current = await readState(docker, plan.containerName);
      const connected = current?.openvpn === "CONNECTED" &&
        current.connectedAt !== null;
      if (
        connected && cfg.targets.length > 0 &&
        (await runProbes(
          docker,
          plan.containerName,
          cfg.targets,
          REUSE_PROBE_TIMEOUT_SECONDS,
        )).every((p) => p.result !== "open" && p.result !== "refused")
      ) {
        logger.warning(
          "Tunnel {container} reports connected but no target answered; recreating it",
          { container: plan.containerName },
        );
        await docker.removeContainer(plan.containerName);
        needsStart = true;
      } else if (connected) {
        reused = true;
        state = current;
        logger.info("Reusing connected tunnel {container}", {
          container: plan.containerName,
        });
      } else if (current?.profile === "waiting") {
        logger.info(
          "Tunnel {container} is waiting for its profile; delivering it",
          {
            container: plan.containerName,
          },
        );
        await deliverSecrets(docker, cfg, plan);
      } else {
        logger.info("Tunnel {container} is reconnecting; waiting", {
          container: plan.containerName,
        });
      }
    } else {
      logger.info("Recreating tunnel {container} ({reason})", {
        container: plan.containerName,
        reason: !existing.running
          ? `container ${existing.status}`
          : credentialsChanged
          ? "credentials changed"
          : "configuration changed",
      });
      await docker.removeContainer(plan.containerName);
    }
  }

  let createdNetwork = false;
  let startedContainer = false;
  try {
    if (needsStart) {
      createdNetwork = await ensureNetwork(docker, logger, cfg, plan);
      logger.info(
        "Starting tunnel container {container} on {network} ({subnet})",
        {
          container: plan.containerName,
          network: plan.networkName,
          subnet: plan.subnet,
        },
      );
      await docker.runDetached(plan.runArgs);
      startedContainer = true;
      await deliverSecrets(docker, cfg, plan);
    }

    if (!reused) {
      state = await waitForConnected(
        docker,
        plan.containerName,
        cfg.connectTimeoutSeconds,
        sleep,
      );
    }
    if (!state) {
      throw new Error(`could not read the state of ${plan.containerName}`);
    }

    const net = parseCidr(plan.subnet)!;
    const overlap = overlappingPushedNetworks(state.pushed, net);
    if (overlap.length > 0) {
      await docker.removeContainer(plan.containerName, { ignoreSignal: true });
      startedContainer = false;
      if (overlap.some(isFullTunnelRoute)) {
        throw new Error(
          `pushed full-tunnel route(s) ${
            overlap.join(", ")
          } cover the tunnel's Docker network ${plan.subnet}; tunnel removed. Add extraDirectives: ["pull-filter ignore redirect-gateway"] (or use a split-tunnel profile) so OpenVPN does not override the container's default route.`,
        );
      }
      throw new Error(
        `pushed network(s) ${
          overlap.join(", ")
        } overlap the tunnel's Docker network ${plan.subnet}; tunnel removed. Set a different network.subnet.`,
      );
    }
  } catch (err) {
    if (startedContainer) {
      await docker.removeContainer(plan.containerName, { ignoreSignal: true })
        .catch(() => {});
    }
    if (createdNetwork) {
      await docker.removeNetwork(plan.networkName, { ignoreSignal: true })
        .catch(() => {});
    }
    throw err;
  }

  logger.info(
    "Tunnel {container} is up at {address} with {count} pushed route(s)",
    {
      container: plan.containerName,
      address: state.vpnAddress ?? state.pushed.vpnAddress ?? "unknown",
      count: state.pushed.routes.length,
    },
  );

  return {
    state: "up",
    driver: "container",
    containerName: plan.containerName,
    networkName: plan.networkName,
    subnet: plan.subnet,
    image: plan.image,
    reused,
    vpnAddress: state.pushed.vpnAddress ?? state.vpnAddress,
    vpnNetwork: state.pushed.vpnNetwork,
    routes: state.pushed.routes,
    dns: cfg.dns.mode === "custom"
      ? cfg.dns.servers
      : cfg.dns.mode === "off"
      ? []
      : state.pushed.dns,
    searchDomains: cfg.dns.mode === "custom"
      ? cfg.dns.searchDomains
      : cfg.dns.mode === "off"
      ? []
      : state.pushed.searchDomains,
    forwards: cfg.forwards.map((f, i) => ({
      name: forwardName(f, i),
      bindAddress: f.bindAddress,
      localPort: f.localPort,
      remoteHost: f.remoteHost,
      remotePort: f.remotePort,
    })),
    socks: cfg.socks
      ? {
        bindAddress: cfg.socks.bindAddress,
        port: cfg.socks.port,
        authenticated: cfg.socks.username !== undefined,
      }
      : null,
    profileAdjustments: plan.profileAdjustments,
    configHash: plan.configHash,
    updatedAt: now().toISOString(),
  };
}

async function deliverSecrets(
  docker: Docker,
  cfg: TunnelConfig,
  plan: Plan,
): Promise<void> {
  await deliver(
    docker,
    plan.containerName,
    `${RUN_DIR}/profile.ovpn`,
    plan.profileText,
  );
  if (
    plan.needsCredentials && cfg.username !== undefined &&
    cfg.password !== undefined
  ) {
    await deliver(
      docker,
      plan.containerName,
      AUTH_FILE,
      `${cfg.username}\n${cfg.password}\n`,
    );
  }
  if (cfg.socks?.username !== undefined && cfg.socks.password !== undefined) {
    await deliver(
      docker,
      plan.containerName,
      `${RUN_DIR}/socks`,
      `${cfg.socks.username}\n${cfg.socks.password}\n`,
    );
  }
  await deliver(
    docker,
    plan.containerName,
    SECRETS_HASH_FILE,
    `${plan.secretsHash}\n`,
  );
  const r = await docker.exec(plan.containerName, [
    "touch",
    `${RUN_DIR}/ready`,
  ]);
  if (r.code !== 0) {
    throw new Error(`could not start OpenVPN in ${plan.containerName}`);
  }
}

async function ensureNetwork(
  docker: Docker,
  logger: Logger,
  cfg: TunnelConfig,
  plan: Plan,
): Promise<boolean> {
  const existing = await docker.inspectNetwork(plan.networkName);
  if (existing) {
    if (!ownedBy(existing.labels, cfg)) {
      throw new Error(
        `Docker network ${plan.networkName} exists with subnet ${
          existing.subnets.join(", ") || "none"
        } and is not managed by definition "${cfg.definitionName}"; refusing to touch it`,
      );
    }
    if (existing.subnets.includes(plan.subnet)) return false;
    if (existing.containers.length > 0) {
      throw new Error(
        `Docker network ${plan.networkName} has subnet ${
          existing.subnets.join(", ")
        } but ${plan.subnet} is configured, and containers are still attached: ${
          existing.containers.join(", ")
        }`,
      );
    }
    logger.info("Recreating network {network} with subnet {subnet}", {
      network: plan.networkName,
      subnet: plan.subnet,
    });
    await docker.removeNetwork(plan.networkName);
  }
  await docker.createNetwork(plan.networkName, plan.subnet, ownerLabels(cfg));
  return true;
}

async function waitForConnected(
  docker: Docker,
  container: string,
  timeoutSeconds: number,
  sleep: (ms: number) => Promise<void>,
): Promise<TunnelState> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (true) {
    const info = await docker.inspectContainer(container);
    if (!info || !info.running) {
      const lines = info ? diagnosticLines(await docker.logs(container)) : [];
      if (info) await docker.removeContainer(container, { ignoreSignal: true });
      throw new Error(
        `tunnel container ${container} stopped before connecting (exit ${
          info?.exitCode ?? "unknown"
        }):\n  ${lines.join("\n  ") || "no diagnostic lines in the log"}`,
      );
    }
    const state = await readState(docker, container);
    if (state?.openvpn === "CONNECTED" && state.connectedAt) return state;
    if (Date.now() >= deadline) {
      const lines = diagnosticLines(await docker.logs(container));
      await docker.removeContainer(container, { ignoreSignal: true });
      throw new Error(
        `tunnel ${container} did not connect within ${timeoutSeconds}s (last state ${
          state?.openvpn ?? "unknown"
        }); container removed:\n  ${
          lines.join("\n  ") || "no diagnostic lines in the log"
        }`,
      );
    }
    await sleep(1000);
  }
}

/** Parse `vpn-probe` output into results, in the order of `targets`. */
export function parseProbes(
  text: string,
  targets: TargetConfig[],
): ProbeResult[] {
  const byKey = new Map<
    string,
    { result: ProbeResult["result"]; latencyMs: number | null }
  >();
  for (const line of text.split(/\r?\n/)) {
    const [host, port, result, ms] = line.trim().split(",");
    if (!host || !port || !result) continue;
    const known = ["open", "refused", "timeout", "dns", "error"];
    byKey.set(`${host},${port}`, {
      result:
        (known.includes(result) ? result : "error") as ProbeResult["result"],
      latencyMs: ms !== undefined && /^\d+$/.test(ms) ? Number(ms) : null,
    });
  }
  return targets.map((t, i) => {
    const hit = byKey.get(`${t.host},${t.port}`);
    return {
      name: t.name ?? `target-${i + 1}`,
      host: t.host,
      port: t.port,
      result: hit?.result ?? "error",
      latencyMs: hit?.latencyMs ?? null,
    };
  });
}

async function runProbes(
  docker: Docker,
  container: string,
  targets: TargetConfig[],
  timeoutSeconds: number,
): Promise<ProbeResult[]> {
  const r = await docker.exec(container, [
    "vpn-probe",
    String(timeoutSeconds),
    ...targets.map((t) => `${t.host},${t.port}`),
  ], { timeoutMs: (timeoutSeconds + 15) * 1000 });
  return parseProbes(r.stdout, targets);
}

/** Report tunnel state and probe each target over TCP from inside the tunnel. */
export async function tunnelStatus(
  cfg: TunnelConfig,
  deps: Deps,
  options: { targets?: TargetConfig[]; probeTimeoutSeconds: number },
): Promise<StatusRecord> {
  const { docker } = deps;
  const now = deps.now ?? (() => new Date());
  const { containerName } = resolveNames(cfg);
  const targets = options.targets ?? cfg.targets;
  for (const [i, t] of targets.entries()) {
    if (!isHostOrIp(t.host)) {
      throw new Error(
        `targets[${i}]: "${t.host}" is not a hostname or IPv4 address`,
      );
    }
  }
  const skipped = (): ProbeResult[] =>
    targets.map((t, i) => ({
      name: t.name ?? `target-${i + 1}`,
      host: t.host,
      port: t.port,
      result: "skipped",
      latencyMs: null,
    }));

  const info = await docker.inspectContainer(containerName);
  if (info && !ownedBy(info.labels, cfg)) {
    throw new Error(
      `container ${containerName} exists but is not managed by definition "${cfg.definitionName}" (it may belong to a definition of the same name in another repository; set containerName); refusing to inspect it`,
    );
  }
  const base = {
    containerName,
    checkedAt: now().toISOString(),
  };
  if (!info || !info.running) {
    return {
      ...base,
      state: info ? "stopped" : "absent",
      containerStatus: info?.status ?? "absent",
      openvpnState: null,
      vpnAddress: null,
      connectedAt: null,
      routes: [],
      probes: skipped(),
      reachable: 0,
    };
  }

  const state = await readState(docker, containerName);
  const up = state?.openvpn === "CONNECTED";
  let probes = skipped();
  if (up && targets.length > 0) {
    probes = await runProbes(
      docker,
      containerName,
      targets,
      options.probeTimeoutSeconds,
    );
  }
  return {
    ...base,
    state: up
      ? "up"
      : state?.profile === "waiting"
      ? "waiting-for-profile"
      : "connecting",
    containerStatus: info.status,
    openvpnState: state?.openvpn ?? null,
    vpnAddress: state?.pushed.vpnAddress ?? state?.vpnAddress ?? null,
    connectedAt: state?.connectedAt ?? null,
    routes: state?.pushed.routes.map((r) => r.network) ?? [],
    probes,
    reachable: probes.filter((p) => p.result === "open").length,
  };
}

function truncate(text: string): { text: string; truncated: boolean } {
  if (text.length <= OUTPUT_LIMIT) return { text, truncated: false };
  return { text: text.slice(0, OUTPUT_LIMIT), truncated: true };
}

const FORBIDDEN_EXEC_ENV =
  /^(DOCKER_.*|PATH|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|COMSPEC|PATHEXT|LD_.*|DYLD_.*)$/i;

/**
 * Run a command inside the tunnel's network: in the tunnel container itself
 * (as `nobody`, so `/run/vpn` secrets are unreadable), or (with `image`) in a
 * throwaway container sharing its network namespace.
 */
export async function execInTunnel(
  cfg: TunnelConfig,
  deps: Deps,
  options: {
    command: string[];
    image?: string;
    stdin?: string;
    env?: Record<string, string>;
    timeoutSeconds: number;
  },
): Promise<ExecRecord> {
  const { docker } = deps;
  const now = deps.now ?? (() => new Date());
  const { containerName } = resolveNames(cfg);
  if (options.image !== undefined && !DOCKER_IMAGE.test(options.image)) {
    throw new Error(
      `image "${options.image}" is not a valid Docker image reference`,
    );
  }
  const info = await docker.inspectContainer(containerName);
  if (info && !ownedBy(info.labels, cfg)) {
    throw new Error(
      `container ${containerName} exists but is not managed by definition "${cfg.definitionName}" (it may belong to a definition of the same name in another repository; set containerName); refusing to run commands in it`,
    );
  }
  if (!info?.running) {
    throw new Error(`tunnel ${containerName} is not running; run ensure first`);
  }
  const state = await readState(docker, containerName);
  if (state?.openvpn !== "CONNECTED") {
    throw new Error(
      `tunnel ${containerName} is not connected (state ${
        state?.openvpn ?? "unknown"
      }); run ensure first`,
    );
  }
  for (const key of Object.keys(options.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`env key "${key}" is not a valid variable name`);
    }
    if (FORBIDDEN_EXEC_ENV.test(key)) {
      throw new Error(
        `env key "${key}" is reserved because it affects the host docker CLI`,
      );
    }
  }
  const started = Date.now();
  const ranAt = now().toISOString();
  const runOptions = {
    stdin: options.stdin,
    env: options.env,
    timeoutMs: options.timeoutSeconds * 1000,
  };
  // Killing the docker CLI on a timeout leaves the command running in
  // Docker, so stop it there too (also when the docker call itself fails).
  const { logger } = deps;
  let r;
  if (options.image) {
    const sidecarName = `${containerName.slice(0, 95)}-exec-${
      crypto.randomUUID().slice(0, 12)
    }`;
    const removeSidecar = () =>
      docker.removeContainer(sidecarName, { ignoreSignal: true }).catch(
        (e) =>
          logger.warning("Could not remove exec container {name}: {error}", {
            name: sidecarName,
            error: (e as Error).message,
          }),
      );
    try {
      r = await docker.runInNetns(
        containerName,
        options.image,
        options.command,
        {
          ...runOptions,
          name: sidecarName,
          labels: ownerLabels(cfg),
        },
      );
    } catch (err) {
      await removeSidecar();
      throw err;
    }
    if (r.timedOut) await removeSidecar();
  } else {
    const killCommand = () =>
      docker.killExecProcesses(containerName).catch((e) =>
        logger.warning(
          "Could not stop the timed-out command in {container}: {error}",
          { container: containerName, error: (e as Error).message },
        )
      );
    try {
      r = await docker.exec(containerName, options.command, {
        ...runOptions,
        user: "nobody",
      });
    } catch (err) {
      await killCommand();
      throw err;
    }
    if (r.timedOut) await killCommand();
  }
  const out = truncate(r.stdout);
  const err = truncate(r.stderr);
  return {
    command: options.command,
    image: options.image ?? null,
    exitCode: r.code,
    stdout: out.text,
    stderr: err.text,
    stdoutTruncated: out.truncated,
    stderrTruncated: err.truncated,
    timedOut: r.timedOut === true,
    durationMs: Date.now() - started,
    ranAt,
  };
}

/** Remove the tunnel container and its network. Idempotent. */
export async function downTunnel(
  cfg: TunnelConfig,
  deps: Deps,
): Promise<TunnelRecord> {
  const { docker, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const { containerName, networkName } = resolveNames(cfg);

  const info = await docker.inspectContainer(containerName);
  if (info) {
    if (!ownedBy(info.labels, cfg)) {
      throw new Error(
        `container ${containerName} is not managed by definition "${cfg.definitionName}"; refusing to remove it`,
      );
    }
    logger.info("Removing tunnel container {container}", {
      container: containerName,
    });
    await docker.removeContainer(containerName);
  } else {
    logger.info("Tunnel container {container} is already gone", {
      container: containerName,
    });
  }

  let subnet: string | null = null;
  const network = await docker.inspectNetwork(networkName);
  if (network) {
    subnet = network.subnets[0] ?? null;
    if (!ownedBy(network.labels, cfg)) {
      logger.warning(
        "Leaving network {network}: not managed by this definition",
        {
          network: networkName,
        },
      );
    } else if (
      network.containers.filter((c) => c !== containerName).length > 0
    ) {
      logger.warning(
        "Leaving network {network}: other containers are attached",
        {
          network: networkName,
        },
      );
    } else {
      logger.info("Removing network {network}", { network: networkName });
      await docker.removeNetwork(networkName);
    }
  }

  return {
    state: "down",
    driver: "container",
    containerName,
    networkName,
    subnet,
    image: null,
    reused: false,
    vpnAddress: null,
    vpnNetwork: null,
    routes: [],
    dns: [],
    searchDomains: [],
    forwards: [],
    socks: null,
    profileAdjustments: [],
    configHash: null,
    updatedAt: now().toISOString(),
  };
}

export { ProfileError };
