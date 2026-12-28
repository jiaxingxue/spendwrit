// Whether a new D1 migration only adds something. The SQL is read as text and never run.
// An allowlist: a statement that is not recognised here means Tier B.

/** Any file below a directory named "migrations". */
export function isMigration(path) {
  return /(^|\/)migrations\//i.test(path);
}

const TOKENS = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g;

/** Statements with comments removed and quoted text blanked, so nothing inside quotes is read as SQL. */
function statements(sql) {
  const bare = sql.replace(TOKENS, (t) => (t.startsWith("--") || t.startsWith("/*") ? " " : t.startsWith("'") ? "''" : '"?"'));
  // A parameter ($a, @a, :a, #a, ?) can swallow a quote, so none is accepted.
  if (/['"`[\]$@:#?]|\/\*/.test(bare.replaceAll("''", "").replaceAll('"?"', ""))) throw new Error("unclosed quote or comment, or a parameter");
  return bare
    .split(";")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s !== "");
}

/**
 * Why a new migration needs Chris; empty when it only adds.
 * Allowed: CREATE TABLE, CREATE INDEX, ALTER TABLE ... ADD COLUMN, and, on a table this same file
 * creates, a UNIQUE index or INSERT. Triggers are not: they change what happens to rows.
 * @param {string} path
 * @param {string | null} sql  the file's text at the PR's head
 * @returns {string[]}
 */
export function migrationProblems(path, sql) {
  if (!path.endsWith(".sql")) return ["not a .sql file"];
  if (typeof sql !== "string") throw new Error("not readable at the head commit");
  const list = statements(sql);
  if (list.length === 0) return ["no SQL statement found"];
  const created = new Set();
  const problems = [];
  for (const s of list) {
    // IF NOT EXISTS may name a table that is already there, so it doesn't count as created here.
    const table = /^CREATE TABLE (IF NOT EXISTS )?(\w+) ?\(/i.exec(s);
    if (table) {
      if (!table[1]) created.add(table[2].toLowerCase());
      continue;
    }
    if (/^CREATE INDEX (IF NOT EXISTS )?\w+ ON \w+ ?\(/i.test(s)) continue;
    if (/^ALTER TABLE \w+ ADD COLUMN \w+/i.test(s)) continue;
    const own = /^CREATE UNIQUE INDEX (?:IF NOT EXISTS )?\w+ ON (\w+) ?\(/i.exec(s) ?? /^INSERT INTO (\w+) ?(?=\(|VALUES\b|SELECT\b)/i.exec(s);
    if (own && created.has(own[1].toLowerCase())) continue;
    problems.push(`"${s.slice(0, 60)}"`);
  }
  return problems;
}
