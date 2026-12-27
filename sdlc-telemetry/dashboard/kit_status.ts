import { dirname, join, resolve } from "node:path";

const defaultManifest = new URL(
  "../../factory-kit/manifest.yaml",
  import.meta.url,
);

export async function referenceVersion(
  manifest?: string | URL,
): Promise<string | null> {
  if (!manifest) {
    return (await referenceVersion(defaultManifest)) ??
      (await referenceVersion(new URL("../../../factory-kit/manifest.yaml", import.meta.url)));
  }
  try {
    return /^version:\s*["']?(\d+(?:\.\d+)+)["']?\s*$/m.exec(
      await Deno.readTextFile(manifest),
    )?.[1] ?? null;
  } catch {
    return null;
  }
}
async function hash(root: string, rel: string) {
  const cacheHelper =
    /^skills(?:-r[a-f0-9]{16})?\/converge-loop\/cache-trial\/\.claude\/agents\/factory-long-analysis\.md$/
      .test(rel);
  if (
    !/^[\w.@+-]+(?:\/[\w.@+-]+)*$/.test(rel) ||
    (!cacheHelper && rel.split("/").some((x) => x.startsWith(".")))
  ) return null;
  const path = resolve(root, rel);
  try {
    if (
      await Deno.realPath(path) !== path || !(await Deno.lstat(path)).isFile
    ) return null;
    const bytes = new Uint8Array(
      await crypto.subtle.digest("SHA-256", await Deno.readFile(path)),
    );
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

export async function kitStatus(db: string, reference: string | null) {
  const empty = {
    reference,
    version: null,
    syncedAt: null,
    policy: "unknown",
    drift: [] as string[],
    count: 0,
    status: "Unverified",
  };
  try {
    const root = await Deno.realPath(dirname(dirname(db)));
    const path = join(root, "factory/kit.lock.json");
    try {
      await Deno.lstat(path);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
      const manifest = join(root, ".swamp/pulled-extensions/@rogueco/factory-kit/manifest.yaml");
      if (await Deno.realPath(manifest) !== manifest || !(await Deno.lstat(manifest)).isFile) {
        return empty;
      }
      const version = await referenceVersion(manifest);
      return version ? { ...empty, status: "Registry", version, policy: "Manifest only" } : empty;
    }
    if (
      await Deno.realPath(path) !== path || !(await Deno.lstat(path)).isFile
    ) return empty;
    const lock = JSON.parse(await Deno.readTextFile(path));
    if (
      typeof lock.version !== "string" || !/^\d+(\.\d+)+$/.test(lock.version) ||
      !lock.files || !lock.files["manifest.yaml"] || !("policyHash" in lock)
    ) return empty;
    if (lock.runtime) {
      if (!/^[a-f0-9]{16}$/.test(lock.runtime.revision)) return empty;
      const rel = "factory/revisions/" + lock.runtime.revision + ".json";
      if (!lock.runtime.digest || await hash(root, rel) !== lock.runtime.digest) {
        return { ...empty, status: "Drift", drift: [rel] };
      }
      const runtime = JSON.parse(await Deno.readTextFile(join(root, rel)));
      for (const [path, sha] of Object.entries(lock.localOverrides ?? {})) {
        if (!Object.hasOwn(lock.files, path)) return empty;
        lock.files[path] = sha;
      }
      Object.assign(lock.files, runtime.files, lock.runtime.launchers ?? {});
      if (typeof lock.parallelVersion === "string" && /^\d+(\.\d+)+$/.test(lock.parallelVersion)) {
        lock.version = lock.parallelVersion;
      }
    }
    const entries = Object.entries(lock.files);
    if (
      entries.length > 2000 ||
      entries.some(([, sha]) => typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha))
    ) return empty;
    const drift: string[] = [];
    for (const [rel, sha] of entries) {
      if (await hash(root, rel) !== sha) drift.push(rel);
    }
    let policy = "Default";
    const local = "factory/kit-local.json";
    try {
      await Deno.lstat(join(root, local));
      policy = lock.policyHash && await hash(root, local) === lock.policyHash ? "Local" : "Changed";
    } catch (e) {
      if (lock.policyHash || !(e instanceof Deno.errors.NotFound)) {
        policy = "Missing";
      }
    }
    const status = drift.length
      ? "Drift"
      : policy === "Changed" || policy === "Missing"
      ? "Review settings"
      : !reference
      ? "Reference unavailable"
      : lock.version === reference
      ? "Current"
      : lock.version.localeCompare(reference, "en", { numeric: true }) < 0
      ? "Behind"
      : "Ahead";
    return {
      reference,
      version: lock.version,
      syncedAt: typeof lock.syncedAt === "string" &&
          Number.isFinite(Date.parse(lock.syncedAt))
        ? lock.syncedAt
        : null,
      policy,
      drift,
      count: entries.length,
      status,
    };
  } catch {
    return empty;
  }
}
