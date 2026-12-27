// Invoked only in an empty temporary directory by the Factory Kit launcher.
import {
  getRunReplay,
  openTelemetryDb,
  saveRunToSqlite,
} from "../extensions/behaviors/_lib/sqlite_store.ts";
import { FinalizeRunInput } from "../extensions/behaviors/_lib/schema.ts";
import { Catalogue } from "../extensions/behaviors/_lib/price_reader.ts";
import { readCosts } from "./accounting.ts";

if (import.meta.main) {
  const db = ".swamp/sdlc-telemetry.sqlite", prices = ".swamp/demo-catalogue.json";
  if (Array.from(Deno.readDirSync(".swamp")).length) {
    throw Error("Demo requires an empty scratch controller");
  }
  const startedAt = new Date().toISOString(), finishedAt = startedAt;
  const provider = "openai", model = "example-text", runId = "demo-first-help";
  const catalogue = Catalogue.parse({
    revision: crypto.randomUUID(),
    schemaVersion: 1,
    unit: "USD per million tokens",
    firstSync: startedAt,
    lastSync: startedAt,
    entries: {
      "openai/example-text": {
        provider,
        model,
        confirmedAt: startedAt,
        listed: true,
        versions: [{
          source: "genai-prices",
          rates: { input: 8, output: 40, cacheRead: 0.4 },
          observedAt: startedAt,
        }],
      },
    },
  });
  Deno.writeTextFileSync(prices, JSON.stringify(catalogue), { createNew: true, mode: 0o600 });
  saveRunToSqlite(
    db,
    FinalizeRunInput.parse({
      runId,
      path: {
        project: "synthetic",
        workItem: "first-help",
        lane: "guided",
        driver: "demo",
        useCouncil: false,
      },
      status: "done",
      startedAt,
      finishedAt,
      stages: [{
        stage: "design",
        startedAt,
        finishedAt,
        agentCalls: [{
          provider,
          model,
          startedAt,
          finishedAt,
          callId: "example",
          role: "lead",
          effort: "high",
          inputTokens: 100000,
          outputTokens: 10000,
          cacheReadTokens: 500000,
          cacheWriteTokens: 0,
          costUsd: null,
        }],
      }],
    }),
  );
  const replay = getRunReplay(db, runId);
  const store = openTelemetryDb(db);
  try {
    const cost = (await readCosts(".", prices).projection(store)).runCosts.get(runId);
    if (cost?.estimatedUsd !== 1.4 || replay?.agentCalls.length !== 1 || !replay.events.length) {
      throw Error("Demo replay or pricing failed");
    }
    console.log(
      JSON.stringify({
        runId,
        startedAt,
        events: replay.events.length,
        estimatedUsd: cost.estimatedUsd,
      }),
    );
  } finally {
    store.close();
  }
}
