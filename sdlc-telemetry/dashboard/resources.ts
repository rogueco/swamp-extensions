import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type Project = { name: string; dbPath: string };
const day = 86400_000;
async function modified(path: string) {
  try {
    const info = await Deno.lstat(path);
    return info.isFile ? info.mtime?.getTime() ?? null : null;
  } catch {
    return null;
  }
}
async function folder(path: string) {
  try {
    return (await Deno.lstat(path)).isDirectory;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
}

export async function controller(p: Project, now: number) {
  const base = dirname(p.dbPath), dir = join(base, "factory-simulators");
  const result = {
    name: p.name,
    tlc: await modified(join(base, "factory-cleanup", "tlc.ok")),
    simulator: await modified(join(base, "factory-cleanup", "simulator.ok")),
    records: [] as { device: string; modified: number; old: boolean }[],
    receipts: 0,
    old: 0,
    partial: false,
  };
  try {
    if (await folder(dir)) {
      for await (const e of Deno.readDir(dir)) {
        if (!e.isFile || !/^([a-f0-9]{32})\.json$/.test(e.name)) continue;
        const stamp = await modified(join(dir, e.name));
        if (stamp) {
          result.receipts++;
          const old = now - stamp > day;
          if (old) result.old++;
          result.records.push({
            device: "factory-kit-" + e.name.slice(0, -5),
            modified: stamp,
            old,
          });
        } else result.partial = true;
      }
    }
  } catch {
    result.partial = true;
  }
  return result;
}

export async function scratch(base: string, now: number, limit = 100000) {
  const folders: { name: string; bytes: number; modified: number | null; old: boolean }[] = [];
  const report = { count: 0, bytes: 0, old: 0, partial: false, folders };
  let visited = 0, incomplete = false;
  async function measure(path: string, depth: number): Promise<number> {
    const dir = await Deno.lstat(path);
    if (!dir.isDirectory || depth > 8) {
      report.partial = incomplete = true;
      return now;
    }
    let latest = dir.mtime?.getTime() ?? now;
    for await (const entry of Deno.readDir(path)) {
      if (++visited > limit) {
        report.partial = incomplete = true;
        return now;
      }
      const child = join(path, entry.name);
      if (entry.isDirectory) latest = Math.max(latest, await measure(child, depth + 1));
      else if (entry.isFile) {
        const s = await Deno.lstat(child);
        if (s.isFile) {
          report.bytes += s.blocks == null ? s.size : s.blocks * 512;
          latest = Math.max(latest, s.mtime?.getTime() ?? now);
        }
      }
    }
    return latest;
  }
  async function record(path: string, name: string) {
    incomplete = false;
    const start = report.bytes;
    const modified = await measure(path, 0);
    const old = now - modified > day;
    report.count++;
    if (old) report.old++;
    folders.push({
      name,
      bytes: report.bytes - start,
      modified: incomplete ? null : modified,
      old,
    });
  }
  try {
    for await (const e of Deno.readDir(base)) {
      if (!e.isDirectory || visited > limit) continue;
      const path = join(base, e.name);
      try {
        if (/^tmp\.[a-zA-Z0-9]+$/.test(e.name)) {
          const states = join(path, "states");
          if (!await folder(states)) continue;
          let matched = false;
          for await (const item of Deno.readDir(states)) {
            if (item.isDirectory && /^\d{2}(?:-\d{2}){5}$/.test(item.name)) {
              matched = true;
              break;
            }
          }
          if (!matched) continue;
          await record(states, e.name + "/states");
        } else if (/^factory-(?:formal|tlc)-[\w-]+$/.test(e.name)) {
          await record(path, e.name);
        }
      } catch {
        report.partial = true;
      }
    }
  } catch {
    report.partial = true;
  }
  folders.sort((a, b) => Number(b.old) - Number(a.old) || b.bytes - a.bytes);
  return report;
}

export function inventory(
  data: { devices: Record<string, Array<{ name: string; state: string; dataPathSize?: number }>> },
  prefixes: string[] = [],
) {
  const all = Object.values(data.devices).flat();
  const devices = all.filter((d) =>
    ["factory-", ...prefixes].some((prefix) =>
      prefix && d.name.toLowerCase().startsWith(prefix.toLowerCase())
    )
  ).map((d) => ({
    name: d.name,
    state: d.state,
    bytes: Number.isSafeInteger(d.dataPathSize) && d.dataPathSize! >= 0 ? d.dataPathSize! : null,
  })).sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
  return {
    total: all.length,
    devices,
    booted: devices.filter((d) => d.state === "Booted").length,
    bytes: devices.reduce((n, d) => n + (d.bytes ?? 0), 0),
    unknown: devices.filter((d) => d.bytes === null).length,
  };
}
async function simulators(prefixes: string[]) {
  if (Deno.build.os !== "darwin") return null;
  try {
    const out = await new Deno.Command("/usr/bin/xcrun", {
      args: ["simctl", "list", "devices", "--json"],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
      signal: AbortSignal.timeout(12000),
    }).output();
    return out.success
      ? inventory(JSON.parse(new TextDecoder().decode(out.stdout)), prefixes)
      : null;
  } catch {
    return null;
  }
}

// Only opening the machine page should cause a directory scan or a simulator query.
export function diskSpace() {
  return statfs(tmpdir()).then((s) => ({ free: s.bavail * s.bsize, total: s.blocks * s.bsize }))
    .catch(() => null);
}

export function resourceMonitor(projects: Project[], prefixes: string[] = []) {
  async function snapshot() {
    const checked = Date.now(), base = tmpdir();
    const [disk, tlc, sim, controllers] = await Promise.all([
      diskSpace(),
      scratch(base, checked),
      simulators(prefixes),
      Promise.all(projects.map((p) => controller(p, checked))),
    ]);
    return { checked, disk, tlc, sim, controllers };
  }
  let cached: ReturnType<typeof snapshot> | undefined, expires = 0;
  return () => {
    if (!cached || Date.now() > expires) {
      cached = snapshot();
      expires = Date.now() + 300000;
    }
    return cached;
  };
}
