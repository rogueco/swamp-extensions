import { realPath } from "./_lib/platform.ts";
import { type LogContext, loggedMethods } from "./_lib/logging.ts";
import { checkedHelper, skillsDir } from "./_lib/kit_paths.ts";
import { runCommand } from "./_lib/process.ts";
import { z } from "npm:zod@4.3.6";

const input = z.object({ mode: z.enum(["scheduled", "manual"]) });
const counts = z.object({
  collected: z.number().int().nonnegative(),
  analysed: z.number().int().nonnegative(),
  proposals: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
});

/** Run the local improvement collector and publish only aggregate counts to Swamp. */
export const model = {
  type: "@rogueco/factory-kit/improvement",
  version: "2026.12.31.4",
  globalArguments: z.object({}),
  resources: {
    summary: {
      description: "Aggregate counts only. Evidence remains private to the local installation.",
      schema: counts,
      lifetime: "infinite",
      garbageCollection: "90d",
    },
  },
  methods: loggedMethods({
    improve: {
      description: "Collect offline evidence and evaluate advisory checks.",
      arguments: input,
      execute: async (
        args: z.infer<typeof input>,
        ctx: LogContext & {
          repoDir?: string;
          signal?: AbortSignal;
          writeResource: (spec: string, name: string, value: unknown) => Promise<unknown>;
        },
      ) => {
        const { mode } = input.parse(args);
        const root = await realPath(ctx.repoDir ?? Deno.cwd());
        const collector = await checkedHelper(await skillsDir(root), "factory-improve/improve.py");
        const out = await runCommand("python3", ["-B", collector, "run", "--mode", mode], root, {
          signal: ctx.signal,
          timeoutSeconds: 1800,
        });
        if (!out.success) throw Error("Improvement failed. Inspect the local collector.");
        let result;
        try {
          result = counts.parse(JSON.parse(new TextDecoder().decode(out.stdout)));
        } catch {
          throw Error("Invalid collector summary. Inspect the local report.");
        }
        const receipt = await ctx.writeResource("summary", "factory-improvement", result);
        if (result.errors) throw Error("Some projects unavailable. See local improvement report.");
        return { dataHandles: [receipt] };
      },
    },
  }),
};
