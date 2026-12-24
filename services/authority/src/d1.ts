/**
 * The slice of Cloudflare's D1 API the authority uses, typed locally (as packages/mandates does for
 * Durable Objects) so the code type-checks without @cloudflare/workers-types. The Worker passes the
 * real D1 binding; unit tests pass a node:sqlite adapter (test/sqlite-d1.ts) that runs the same SQL.
 */
export type D1Value = string | number | null;

export interface D1RunResult {
  meta: { changes?: number };
}

export interface D1AllResult<T> {
  results: T[];
}

export interface D1PreparedStatementLike {
  bind(...values: D1Value[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1AllResult<T>>;
  run(): Promise<D1RunResult>;
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatementLike;
  /** Runs every statement in one transaction: all commit or none do. */
  batch(statements: D1PreparedStatementLike[]): Promise<unknown[]>;
}

/** True when a write failed on a UNIQUE / PRIMARY KEY constraint (D1 and node:sqlite word it the same). */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed|PRIMARY KEY constraint failed/.test(`${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`);
}
