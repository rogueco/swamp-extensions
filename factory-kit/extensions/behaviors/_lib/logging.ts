/** Log only fixed method names. Arguments, returned evidence and errors can all contain private data. */
export interface LogContext {
  logger?: {
    info(message: string, fields: { method: string }): void;
    error(message: string, fields: { method: string }): void;
  };
}

/** Keep Swamp's method-specific input and receipt types intact. */
export function loggedMethods<
  T extends Record<string, {
    execute(args: unknown, ctx: LogContext): Promise<unknown>;
  }>,
>(methods: T): T {
  for (const [method, definition] of Object.entries(methods)) {
    const execute = definition.execute;
    definition.execute = async (args, ctx) => {
      ctx.logger?.info("Starting {method}", { method });
      try {
        const result = await execute(args, ctx);
        ctx.logger?.info("Completed {method}", { method });
        return result;
      } catch (error) {
        ctx.logger?.error("Failed {method}", { method });
        throw error;
      }
    };
  }
  return methods;
}
