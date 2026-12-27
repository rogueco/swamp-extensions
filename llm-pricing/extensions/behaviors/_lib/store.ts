import { join } from "node:path";
import {
  Catalogue,
  type Entry,
  key,
  matchScore,
  Quote,
  type Rates,
  resolveEntry,
  staleAfterMs,
  type Target,
} from "./pricing.ts";
import { type Feed, fetchListings, type Listing } from "./sources.ts";

export const dayMs = 86400000;
const same = (a: Quote, b: Quote) =>
  JSON.stringify(Quote.parse(a)) === JSON.stringify(Quote.parse(b));
function changed(a: Rates, b: Rates) {
  return (Object.keys(a) as (keyof Rates)[]).some((k) => {
    const before = a[k], after = b[k];
    return before != null && (after == null || Math.abs(after - before) > before * 0.5);
  });
}
function review(a: Quote, b: Quote) {
  return a.source !== b.source || changed(a.rates, b.rates) || a.tiers.length !== b.tiers.length ||
    a.tiers.some((v, i) => v.above !== b.tiers[i].above || changed(v.rates, b.tiers[i].rates));
}
export function merge(
  old: Catalogue | null,
  rows: Listing[],
  now: string,
  confirmedDelistings: string[] = [],
  fallbackError?: string,
): Catalogue {
  if (!rows.length) throw Error("Empty catalogue");
  if (old && now <= old.lastSync) throw Error("New snapshot must follow the previous sync");
  const entries = structuredClone(old?.entries ?? {});
  if (old) {
    for (const e of Object.values(entries)) {
      if (!e.listed && !e.listingChanges) e.listingChanges = [{ at: old.lastSync, listed: false }];
    }
  }
  // Feed de-duplication may hide a previously explicit gateway model behind
  // a primary alias. Keep that model's price history and review source changes.
  const seen = new Set(rows.map(key));
  const families = rows.filter((r) => r.source === "genai-prices" && r.match);
  rows = rows.slice();
  for (const e of Object.values(entries)) {
    if (
      !e.listed || seen.has(key(e))
    ) continue;
    const matches = families.map((row) => ({ row, weight: matchScore(e, row, row.match) })).filter(
      (x) => x.weight > 0,
    ).sort((a, b) => b.weight - a.weight);
    if (!matches.length) continue;
    if (matches[0].weight === matches[1]?.weight) {
      throw Error("Ambiguous replacement for " + key(e));
    }
    rows.push({ ...matches[0].row, model: e.model, match: undefined });
    seen.add(key(e));
  }
  const pastOutages = structuredClone(old?.pastOutages ?? []);
  if (old?.fallbackError && !fallbackError) {
    pastOutages.push({ from: old.fallbackSince ?? old.lastSync, until: now });
  }
  function withdraw(entry: Entry) {
    if (!entry.pending) return;
    (entry.pastHolds ??= []).push({ from: entry.pending.firstSeenAt ?? old!.lastSync, until: now });
    delete entry.pending;
  }
  for (const entry of Object.values(entries)) {
    if (!seen.has(key(entry)) && !(fallbackError && entry.pending?.source === "OpenRouter")) {
      withdraw(entry);
    }
  }
  const mass: string[] = [];
  // Check each provider separately, so a single truncated section is visible.
  for (const provider of new Set(Object.values(entries).map((e) => e.provider))) {
    const previous = Object.values(entries).filter((e) => e.provider === provider && e.listed);
    const missing = previous.filter((e) =>
      !seen.has(key(e)) &&
      !(fallbackError &&
        (e.versions.at(-1)?.source === "OpenRouter" || e.pending?.source === "OpenRouter"))
    );
    if (missing.length > previous.length * 0.25) {
      mass.push(...missing.map(key));
    }
    for (const entry of missing) {
      (entry.listingChanges ??= []).push({ at: now, listed: false });
      entry.listed = false;
      withdraw(entry);
    }
  }
  if (JSON.stringify(mass.sort()) !== JSON.stringify([...confirmedDelistings].sort())) {
    throw Error(
      "Incomplete price feed. Review and supply exactly these confirmedDelistings: " +
        JSON.stringify(mass),
    );
  }
  for (const row of rows) {
    const id = key(row);
    const entry = entries[id];
    const quote = Quote.parse(row);
    if (!entry) {
      // An exact ID can be new while its usage has long been priced by a family.
      // Bind the inherited quote to this ID only, leaving older resolution intact.
      const family = old && resolveEntry(old, row);
      const inherited = family?.versions.at(-1);
      if (family && inherited && review(inherited, quote)) {
        entries[id] = {
          provider: row.provider,
          model: row.model,
          listed: true,
          confirmedAt: family.confirmedAt,
          versions: [{ ...Quote.parse(inherited), match: undefined, observedAt: now }],
          pending: { ...quote, id: crypto.randomUUID(), firstSeenAt: now, lastSeenAt: now },
        };
        continue;
      }
      entries[id] = {
        provider: row.provider,
        model: row.model,
        listed: true,
        confirmedAt: now,
        versions: [{ ...quote, observedAt: now }],
      };
      continue;
    }
    if (!entry.listed) {
      (entry.listingChanges ??= []).push({ at: now, listed: true });
      // Relisting may displace a family price that became effective during the gap.
      const effective = old && resolveEntry(old, row);
      if (effective && key(effective) !== id) {
        const inherited = effective.versions.at(-1)!;
        if (!same(entry.versions.at(-1)!, { ...Quote.parse(inherited), match: undefined })) {
          (entry.confirmations ??= []).push(entry.confirmedAt);
          entry.confirmedAt = effective.confirmedAt;
          entry.versions.push({ ...Quote.parse(inherited), match: undefined, observedAt: now });
        }
      }
    }
    entry.listed = true;
    const previous = entry.versions.at(-1)!;
    if (review(previous, quote)) {
      if (!entry.pending || !same(entry.pending, quote)) {
        withdraw(entry);
        entry.pending = { ...quote, id: crypto.randomUUID(), firstSeenAt: now, lastSeenAt: now };
      } else entry.pending.lastSeenAt = now;
      continue;
    }
    withdraw(entry);
    (entry.confirmations ??= []).push(entry.confirmedAt);
    if (!same(previous, quote)) entry.versions.push({ ...quote, observedAt: now });
    entry.confirmedAt = now;
  }
  return Catalogue.parse({
    schemaVersion: 1,
    pastOutages,
    fallbackError,
    fallbackSince: fallbackError
      ? (old?.fallbackError ? old.fallbackSince ?? old.lastSync : now)
      : undefined,
    unit: "USD per million tokens",
    revision: crypto.randomUUID(),
    firstSync: old?.firstSync ?? now,
    lastSync: now,
    entries,
  });
}
export function status(c: Catalogue | null, now = Date.now()) {
  const entries = Object.values(c?.entries ?? {});
  const pending = entries.filter((e) => e.pending).map((e) => ({
    provider: e.provider,
    model: e.model,
    id: e.pending!.id,
  }));
  return {
    available: !!c,
    revision: c?.revision ?? null,
    firstSync: c?.firstSync ?? null,
    lastSync: c?.lastSync ?? null,
    stale: !c || now - Date.parse(c.lastSync) > staleAfterMs,
    models: entries.filter((e) => e.listed).length,
    fallbackError: c?.fallbackError ?? null,
    unlisted: entries.filter((e) => !e.listed).length,
    pending,
  };
}
export function newest(local: Catalogue | null, remote?: Catalogue) {
  if (!local || !remote) return local ?? remote ?? null;
  return (remote.modifiedAt ?? remote.lastSync) > (local.modifiedAt ?? local.lastSync)
    ? remote
    : local;
}
export async function load(dir: string) {
  let raw: string;
  try {
    raw = await Deno.readTextFile(join(dir, "catalogue.json"));
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
  return Catalogue.parse(JSON.parse(raw));
}

async function update(dir: string, fn: (c: Catalogue | null) => Promise<Catalogue> | Catalogue) {
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  using lock = await Deno.open(join(dir, "catalogue.lock"), {
    read: true,
    write: true,
    create: true,
    mode: 0o600,
  });
  if (!await lock.tryLock(true)) throw Error("Catalogue update already in progress");
  const old = await load(dir);
  const next = await fn(old);
  if (next === old) return { updated: false, ...status(old) };
  const temp = await Deno.makeTempFile({ dir, prefix: ".prices-" });
  try {
    await Deno.writeTextFile(temp, JSON.stringify(Catalogue.parse(next)) + "\n");
    await Deno.rename(temp, join(dir, "catalogue.json"));
  } catch (error) {
    await Deno.remove(temp).catch(() => {});
    throw error;
  }
  return { updated: true, ...status(next) };
}
export function sync(
  dir: string,
  force = false,
  fetcher: (now: string, signal?: AbortSignal) => Promise<Feed | Listing[]> = fetchListings,
  confirmedDelistings: string[] = [],
  signal?: AbortSignal,
  seed?: Catalogue,
) {
  return update(dir, async (old) => {
    old = newest(old, seed);
    signal?.throwIfAborted();
    const now = new Date().toISOString();
    if (
      !force && !confirmedDelistings.length && old &&
      Date.parse(now) - Date.parse(old.lastSync) < dayMs
    ) return old;
    const result = await fetcher(now, signal);
    signal?.throwIfAborted();
    const { rows, fallbackError } = Array.isArray(result)
      ? { rows: result, fallbackError: undefined }
      : result;
    return merge(old, rows, now, confirmedDelistings, fallbackError);
  });
}
export function accept(dir: string, t: Target, id: string, seed?: Catalogue) {
  return update(dir, (old) => {
    old = newest(old, seed);
    const entry: Entry | undefined = old?.entries[key(t)];
    if (!old || !entry?.pending || entry.pending.id !== id) {
      throw Error("No matching pending price. Check status and history first.");
    }
    if (status(old).stale) throw Error("Refresh the catalogue before accepting a stale price");
    if (old.fallbackError && entry.pending.source === "OpenRouter") {
      throw Error("Gateway prices have not refreshed");
    }
    if (!entry.listed || entry.pending.lastSeenAt !== old.lastSync) {
      throw Error("Sync to confirm this price proposal before acceptance");
    }
    (entry.confirmations ??= []).push(entry.confirmedAt);
    const acceptedAt = new Date().toISOString();
    const observedAt = entry.pending.firstSeenAt ?? acceptedAt;
    entry.versions.push({ ...Quote.parse(entry.pending), observedAt, acceptedAt });
    entry.confirmedAt = old.lastSync;
    delete entry.pending;
    return { ...old, modifiedAt: acceptedAt, revision: crypto.randomUUID() };
  });
}
