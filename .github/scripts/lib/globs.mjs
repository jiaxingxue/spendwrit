// Gitignore-style path patterns, dependency-free.
//
// Used by tier-b-approval (via classify.mjs) and size-check to match changed
// file paths against .github/protected-paths.txt, and by size-check for its
// exclusion list. Semantics follow gitignore(5), with one deliberate gap:
//
//   - Blank lines and lines starting with "#" are ignored. There are no inline
//     comments ("a # b" is the pattern "a # b"), as in gitignore.
//   - A leading "/" or a "/" anywhere but the end anchors the pattern to the
//     repository root. A pattern with no "/" (other than a trailing one)
//     matches a file or directory name at any depth: "wrangler.toml" matches
//     "services/authority/wrangler.toml".
//   - A trailing "/" matches directories only, which for a list of changed
//     files means "anything below a directory with this name or path".
//   - A pattern that matches a directory matches everything below it, so
//     "packages/decisions/combiner*" matches "packages/decisions/combiner.ts"
//     and "packages/decisions/combiner/weights.ts".
//   - "*" matches any run of characters except "/"; "?" one character except
//     "/"; "[abc]", "[a-z]" and "[!abc]" a character class (never "/").
//   - "**/" at the start matches any number of leading directories (including
//     none); "/**" at the end matches everything inside; "/**/" in the middle
//     matches zero or more directories. Any other "**" acts like "*".
//   - "\" escapes the next character.
//   - Matching is case-sensitive, like git on Linux and like GitHub.
//   - NOT supported: negation ("!pattern"). A protected-path list must only
//     ever widen protection, so a "!" line is rejected with an error, which
//     the callers treat as "Tier B" (fail closed).

/**
 * Parse pattern text (the contents of a gitignore-style file).
 * @param {string} text
 * @returns {{ source: string, line: number, regex: RegExp, dirOnly: boolean, anchored: boolean }[]}
 */
export function parsePatterns(text) {
  const patterns = [];
  const lines = String(text).split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = trimTrailingSpaces(raw);
    if (line === "" || line.startsWith("#")) return;
    patterns.push(compilePattern(line, index + 1));
  });
  return patterns;
}

/** Remove trailing unescaped spaces, as gitignore does. */
function trimTrailingSpaces(line) {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
    if (end >= 2 && line[end - 2] === "\\") break;
    end -= 1;
  }
  return line.slice(0, end).replace(/^\s+/, "");
}

/**
 * Compile one pattern line.
 * @param {string} source
 * @param {number} [line]
 */
export function compilePattern(source, line = 0) {
  if (source.startsWith("!")) {
    throw new Error(`line ${line}: negated patterns ("${source}") are not allowed in a protected-path list`);
  }
  let body = source;
  if (body.startsWith("\\!") || body.startsWith("\\#")) body = body.slice(1);
  let dirOnly = false;
  if (body.endsWith("/") && !body.endsWith("\\/")) {
    dirOnly = true;
    body = body.replace(/\/+$/, "");
  }
  let anchored = false;
  if (body.startsWith("/")) {
    anchored = true;
    body = body.replace(/^\/+/, "");
  } else if (body.includes("/")) {
    anchored = true;
  }
  if (body === "") {
    throw new Error(`line ${line}: empty pattern ("${source}")`);
  }
  return { source, line, regex: new RegExp(`^${toRegexBody(body)}$`), dirOnly, anchored };
}

function escapeRegex(ch) {
  return /[\\^$.*+?()[\]{}|/-]/.test(ch) ? `\\${ch}` : ch;
}

function toRegexBody(body) {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "\\") {
      if (i + 1 < body.length) {
        out += escapeRegex(body[i + 1]);
        i += 2;
      } else {
        out += "\\\\";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      if (body[i + 1] === "*") {
        const atStart = i === 0;
        const prevSlash = i > 0 && body[i - 1] === "/";
        const next = body[i + 2];
        const atEnd = i + 2 >= body.length;
        if (atStart && next === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        if (prevSlash && atEnd) {
          out += ".*";
          i += 2;
          continue;
        }
        if (prevSlash && next === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        if (atStart && atEnd) {
          out += ".*";
          i += 2;
          continue;
        }
        // Any other "**" acts like a single "*".
        while (body[i] === "*") i += 1;
        out += "[^/]*";
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = findClassEnd(body, i);
      if (close === -1) {
        out += "\\[";
        i += 1;
        continue;
      }
      let cls = body.slice(i + 1, close);
      let negate = false;
      if (cls.startsWith("!") || cls.startsWith("^")) {
        negate = true;
        cls = cls.slice(1);
      }
      const inner = cls.replace(/\\/g, "\\\\").replace(/\]/g, "\\]").replace(/\[/g, "\\[");
      out += negate ? `(?!/)[^${inner}]` : `(?!/)[${inner}]`;
      i = close + 1;
      continue;
    }
    out += escapeRegex(ch);
    i += 1;
  }
  return out;
}

function findClassEnd(body, open) {
  let j = open + 1;
  if (body[j] === "!" || body[j] === "^") j += 1;
  if (body[j] === "]") j += 1; // a leading "]" is literal
  while (j < body.length) {
    if (body[j] === "]") return j;
    if (body[j] === "/") return -1;
    j += 1;
  }
  return -1;
}

/**
 * The directory prefixes and the full path of a repository path, each with a
 * flag saying whether it is a directory.
 * "a/b/c.ts" -> [["a", true], ["a/b", true], ["a/b/c.ts", false]]
 */
function candidates(path) {
  const clean = String(path).replace(/^\/+/, "");
  const parts = clean.split("/").filter((p) => p !== "");
  const out = [];
  for (let k = 1; k <= parts.length; k += 1) {
    out.push({ full: parts.slice(0, k).join("/"), name: parts[k - 1], isDir: k < parts.length });
  }
  return out;
}

/**
 * Whether one compiled pattern matches a repository-relative file path.
 * @param {ReturnType<typeof compilePattern>} pattern
 * @param {string} path
 */
export function patternMatches(pattern, path) {
  for (const c of candidates(path)) {
    if (pattern.dirOnly && !c.isDir) continue;
    const subject = pattern.anchored ? c.full : c.name;
    if (pattern.regex.test(subject)) return true;
  }
  return false;
}

/**
 * The patterns (by source text) that match a path.
 * @param {ReturnType<typeof parsePatterns>} patterns
 * @param {string} path
 * @returns {string[]}
 */
export function matchingPatterns(patterns, path) {
  return patterns.filter((p) => patternMatches(p, path)).map((p) => p.source);
}

/**
 * Match many paths; returns only those that matched, with their patterns.
 * @param {ReturnType<typeof parsePatterns>} patterns
 * @param {string[]} paths
 * @returns {{ path: string, patterns: string[] }[]}
 */
export function matchPaths(patterns, paths) {
  const out = [];
  for (const path of paths) {
    const hits = matchingPatterns(patterns, path);
    if (hits.length > 0) out.push({ path, patterns: hits });
  }
  return out;
}
