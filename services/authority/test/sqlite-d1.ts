/**
 * Test-only D1 stand-in over node:sqlite (Node 22), so the unit tests run the authority's real SQL
 * and migrations without workerd. The workerd tests (../workerd) use real D1 in Miniflare.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1DatabaseLike, D1PreparedStatementLike, D1Value } from "../src/d1.js";

class Statement implements D1PreparedStatementLike {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    readonly values: D1Value[] = []
  ) {}

  bind(...values: D1Value[]): D1PreparedStatementLike {
    return new Statement(this.db, this.sql, values);
  }

  runSync(): { meta: { changes: number } } {
    const result = this.db.prepare(this.sql).run(...this.values);
    return { meta: { changes: Number(result.changes) } };
  }

  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.values) as T[] };
  }

  async run(): Promise<{ meta: { changes: number } }> {
    return this.runSync();
  }
}

export class SqliteD1 implements D1DatabaseLike {
  readonly db = new DatabaseSync(":memory:");
  /** Statements committed through batch(), for tests that count writes. */
  batches = 0;

  prepare(sql: string): D1PreparedStatementLike {
    return new Statement(this.db, sql);
  }

  async batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
    this.db.exec("BEGIN");
    try {
      const results = statements.map((s) => (s as Statement).runSync());
      this.db.exec("COMMIT");
      this.batches += 1;
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

export const MIGRATIONS_DIR = join(import.meta.dirname, "..", "migrations");

/** Statements of every migration file, in order (split on ";" at a line end). */
export function migrationStatements(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .flatMap((f) =>
      readFileSync(join(MIGRATIONS_DIR, f), "utf8")
        .split(/;\s*$/m)
        .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
        .filter((s) => s.length > 0)
    );
}

export function migratedDb(): SqliteD1 {
  const d1 = new SqliteD1();
  for (const statement of migrationStatements()) {
    d1.db.exec(statement);
  }
  return d1;
}
