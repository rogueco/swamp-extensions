/**
 * A thin wrapper over the `docker` CLI.
 *
 * Secrets are only ever passed on stdin (`docker exec -i`) or through the
 * child's environment by name (`-e NAME` with no value), never as command
 * arguments, which other users on the host can see in the process list.
 */

/** Result of one docker CLI call. */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when the call was killed because `timeoutMs` elapsed. */
  timedOut?: boolean;
}

/** Options for one docker CLI call. */
export interface RunOptions {
  /** Text written to the child's stdin. */
  stdin?: string;
  /** Extra environment for the child (used for `-e NAME` pass-through). */
  env?: Record<string, string>;
  /** Kill the call after this many milliseconds. */
  timeoutMs?: number;
  /** Cancellation from the method run. */
  signal?: AbortSignal;
}

/** Runs `docker <args>`. Injectable so tests can fake Docker. */
export type DockerRunner = (
  args: string[],
  options?: RunOptions,
) => Promise<CommandResult>;

/** The real runner, using `Deno.Command`. */
export const denoDockerRunner: DockerRunner = async (args, options = {}) => {
  const signals: AbortSignal[] = [];
  if (options.signal) signals.push(options.signal);
  const timeout = options.timeoutMs
    ? AbortSignal.timeout(options.timeoutMs)
    : undefined;
  if (timeout) signals.push(timeout);
  // The extension drives Docker; there is no swamp primitive for it. Arguments
  // are built from validated config, and secrets go on stdin, never in args.
  // swamp-quality-ignore deno-command: drives the local docker CLI with validated args and secrets on stdin
  const child = new Deno.Command("docker", {
    args,
    env: options.env,
    stdin: options.stdin !== undefined ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
    signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
  }).spawn();
  if (options.stdin !== undefined) {
    const writer = child.stdin.getWriter();
    try {
      await writer.write(new TextEncoder().encode(options.stdin));
    } finally {
      await writer.close().catch(() => {});
    }
  }
  let out: Deno.CommandOutput;
  try {
    out = await child.output();
  } catch (err) {
    if (timeout?.aborted) {
      return { code: 124, stdout: "", stderr: "timed out", timedOut: true };
    }
    throw err;
  }
  const decoder = new TextDecoder();
  return {
    code: out.code,
    stdout: decoder.decode(out.stdout),
    stderr: decoder.decode(out.stderr),
    timedOut: timeout?.aborted === true && !out.success,
  };
};

/** Timeout for docker calls that do not set their own. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Raised when a docker call fails. The message names the operation, never secrets. */
export class DockerError extends Error {
  constructor(operation: string, result: CommandResult) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3)
      .join(" | ");
    super(`docker ${operation} failed (exit ${result.code}): ${detail}`);
    this.name = "DockerError";
  }
}

/** The subset of `docker inspect` output the extension reads. */
export interface ContainerInfo {
  name: string;
  running: boolean;
  status: string;
  exitCode: number;
  startedAt: string | null;
  labels: Record<string, string>;
}

/** The subset of `docker network inspect` output the extension reads. */
export interface NetworkInfo {
  name: string;
  subnets: string[];
  labels: Record<string, string>;
  containers: string[];
}

/** Docker operations used by the tunnel, over an injectable runner. */
export class Docker {
  constructor(
    private readonly run: DockerRunner = denoDockerRunner,
    private readonly signal?: AbortSignal,
  ) {}

  /** Run docker with the method's signal and a default timeout. */
  private invoke(
    args: string[],
    options: RunOptions = {},
  ): Promise<CommandResult> {
    return this.run(args, {
      signal: this.signal,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      ...options,
    });
  }

  private async call(
    operation: string,
    args: string[],
    options: RunOptions = {},
  ): Promise<CommandResult> {
    const result = await this.invoke(args, options);
    if (result.code !== 0) throw new DockerError(operation, result);
    return result;
  }

  /** Server version, or throws when the daemon is unreachable. */
  async serverVersion(): Promise<string> {
    const r = await this.call("version", [
      "version",
      "--format",
      "{{.Server.Version}}",
    ], { timeoutMs: 20_000 });
    return r.stdout.trim();
  }

  /** True when an image with this tag exists locally. */
  async imageExists(tag: string): Promise<boolean> {
    const r = await this.invoke([
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      tag,
    ]);
    if (r.code !== 0) {
      if (/No such (image|object)/i.test(r.stderr)) return false;
      throw new DockerError("image inspect", r);
    }
    return true;
  }

  /** Build an image from a context directory. */
  async build(tag: string, contextDir: string): Promise<void> {
    await this.call("build", ["build", "-q", "-t", tag, contextDir], {
      timeoutMs: 600_000,
    });
  }

  /** Inspect a container by name, or null when it does not exist. */
  async inspectContainer(name: string): Promise<ContainerInfo | null> {
    const r = await this.invoke(["container", "inspect", name]);
    if (r.code !== 0) {
      if (/No such (container|object)/i.test(r.stderr)) return null;
      throw new DockerError("container inspect", r);
    }
    const parsed = JSON.parse(r.stdout) as Array<{
      Name?: string;
      State?: {
        Running?: boolean;
        Status?: string;
        ExitCode?: number;
        StartedAt?: string;
      };
      Config?: { Labels?: Record<string, string> | null };
    }>;
    const c = parsed[0];
    if (!c) return null;
    return {
      name: (c.Name ?? name).replace(/^\//, ""),
      running: c.State?.Running === true,
      status: c.State?.Status ?? "unknown",
      exitCode: c.State?.ExitCode ?? 0,
      startedAt: c.State?.StartedAt ?? null,
      labels: c.Config?.Labels ?? {},
    };
  }

  /** Names of running containers carrying `label=value`. */
  async runningWithLabel(label: string, value: string): Promise<string[]> {
    const r = await this.call("ps", [
      "ps",
      "--filter",
      `label=${label}=${value}`,
      "--format",
      "{{.Names}}",
    ]);
    return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }

  /** Force-remove a container. No error when it is already gone. */
  async removeContainer(
    name: string,
    options: { ignoreSignal?: boolean } = {},
  ): Promise<void> {
    const r = await this.invoke(["rm", "-f", name], {
      signal: options.ignoreSignal ? undefined : this.signal,
      timeoutMs: 30_000,
    });
    if (r.code !== 0 && !/No such container/i.test(r.stderr)) {
      throw new DockerError("rm", r);
    }
  }

  /** Inspect a network by name, or null when it does not exist. */
  async inspectNetwork(name: string): Promise<NetworkInfo | null> {
    const r = await this.invoke(["network", "inspect", name]);
    if (r.code !== 0) {
      if (/not found|No such network/i.test(r.stderr)) return null;
      throw new DockerError("network inspect", r);
    }
    const parsed = JSON.parse(r.stdout) as Array<{
      Name?: string;
      IPAM?: { Config?: Array<{ Subnet?: string }> | null };
      Labels?: Record<string, string> | null;
      Containers?: Record<string, { Name?: string }> | null;
    }>;
    const n = parsed[0];
    if (!n) return null;
    return {
      name: n.Name ?? name,
      subnets: (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? "").filter(
        Boolean,
      ),
      labels: n.Labels ?? {},
      containers: Object.values(n.Containers ?? {}).map((c) => c.Name ?? ""),
    };
  }

  /** Create a bridge network with a fixed subnet. */
  async createNetwork(
    name: string,
    subnet: string,
    labels: Record<string, string>,
  ): Promise<void> {
    const args = [
      "network",
      "create",
      "--driver",
      "bridge",
      "--subnet",
      subnet,
    ];
    for (const [k, v] of Object.entries(labels)) {
      args.push("--label", `${k}=${v}`);
    }
    args.push(name);
    await this.call("network create", args);
  }

  /** Remove a network. No error when it is already gone. */
  async removeNetwork(
    name: string,
    options: { ignoreSignal?: boolean } = {},
  ): Promise<void> {
    const r = await this.invoke(["network", "rm", name], {
      signal: options.ignoreSignal ? undefined : this.signal,
      timeoutMs: 30_000,
    });
    if (r.code !== 0 && !/not found|No such network/i.test(r.stderr)) {
      throw new DockerError("network rm", r);
    }
  }

  /** `docker run -d` with the given arguments; returns the container id. */
  async runDetached(args: string[]): Promise<string> {
    const r = await this.call("run", ["run", "-d", ...args], {
      timeoutMs: 120_000,
    });
    return r.stdout.trim();
  }

  /** Run a command in a container. Never throws on a non-zero exit. */
  exec(
    container: string,
    command: string[],
    options: {
      user?: string;
      stdin?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
    } = {},
  ): Promise<CommandResult> {
    const args = ["exec"];
    if (options.stdin !== undefined) args.push("-i");
    if (options.user !== undefined) args.push("-u", options.user);
    for (const name of Object.keys(options.env ?? {})) args.push("-e", name);
    args.push(container, ...command);
    return this.invoke(args, options);
  }

  /**
   * Kill every process `exec` started in the tunnel container (they run as
   * `nobody`). Used after a timeout, since killing the docker CLI does not
   * stop the process inside the container. Ignores the method's signal.
   */
  async killExecProcesses(container: string): Promise<void> {
    const r = await this.run(["exec", container, "vpn-kill-exec"], {
      timeoutMs: 30_000,
    });
    if (r.code !== 0) throw new DockerError("exec vpn-kill-exec", r);
  }

  /** Run a throwaway container in another container's network namespace. */
  runInNetns(
    container: string,
    image: string,
    command: string[],
    options: {
      name?: string;
      labels?: Record<string, string>;
      stdin?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
    } = {},
  ): Promise<CommandResult> {
    const args = ["run", "--rm", "--network", `container:${container}`];
    if (options.name !== undefined) args.push("--name", options.name);
    for (const [k, v] of Object.entries(options.labels ?? {})) {
      args.push("--label", `${k}=${v}`);
    }
    if (options.stdin !== undefined) args.push("-i");
    for (const name of Object.keys(options.env ?? {})) args.push("-e", name);
    args.push(image, ...command);
    return this.invoke(args, options);
  }

  /** Last lines of a container's log (stdout and stderr). */
  async logs(container: string, tail = 300): Promise<string> {
    const r = await this.invoke(["logs", "--tail", String(tail), container]);
    return `${r.stdout}\n${r.stderr}`;
  }
}
