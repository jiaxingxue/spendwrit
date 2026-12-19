// Dependency-name comparison for package.json files, treated purely as data.
// Nothing here installs, resolves or executes anything from a package.json.

export const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundleDependencies",
  "bundledDependencies",
  "overrides",
  "resolutions"
];

/**
 * package.json fields where any change is Tier B: they decide which code npm
 * runs (scripts, bin), which packages are installed or linked (workspaces) or
 * how versions are forced (overrides, resolutions, pnpm, dependenciesMeta).
 */
export const SENSITIVE_FIELDS = ["scripts", "workspaces", "overrides", "resolutions", "pnpm", "dependenciesMeta", "bin"];

/** Lockfile names compared entry by entry (any depth, outside node_modules). */
export function isLockfile(path) {
  return /(^|\/)(package-lock|npm-shrinkwrap)\.json$/.test(path) && !/(^|\/)node_modules\//.test(path);
}

/** Version specs that don't come from the npm registry under the same name. */
const NON_REGISTRY = /^(?:git(?:\+[a-z]+)?:|git@|github:|gitlab:|bitbucket:|gist:|https?:|file:|link:|[^@\s]+\/[^@\s]+(?:#.*)?$)/i;

/**
 * Parse package.json text. Throws on invalid JSON or a non-object.
 * @param {string} text
 */
export function parsePackageJson(text) {
  const value = JSON.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("package.json is not a JSON object");
  }
  return value;
}

/**
 * The dependency names one package.json declares, plus any names it pulls in
 * through npm aliases ("x": "npm:other@1") or overrides, and a list of specs
 * that point outside the registry (git, URL, file, GitHub shorthand).
 * @param {Record<string, unknown>} pkg
 * @returns {{ names: Set<string>, nonRegistry: Map<string, string> }}
 */
export function dependencyInfo(pkg) {
  const names = new Set();
  const nonRegistry = new Map();
  const visit = (name, spec) => {
    names.add(name);
    if (typeof spec === "string") {
      const alias = /^npm:((?:@[^/@]+\/)?[^@]+)(?:@.*)?$/.exec(spec.trim());
      if (alias) names.add(alias[1]);
      else if (NON_REGISTRY.test(spec.trim()) && !spec.startsWith("workspace:")) nonRegistry.set(name, spec);
    }
  };
  for (const field of DEPENDENCY_FIELDS) {
    const block = pkg[field];
    if (Array.isArray(block)) {
      for (const name of block) if (typeof name === "string") names.add(name);
    } else if (block && typeof block === "object") {
      walkDeps(block, visit);
    }
  }
  return { names, nonRegistry };
}

function walkDeps(block, visit) {
  for (const [name, spec] of Object.entries(block)) {
    if (spec && typeof spec === "object" && !Array.isArray(spec)) {
      // Nested overrides: { "a": { "b": "1" } } or { "a": { ".": "1", "b": "2" } }
      visit(name, spec["."]);
      walkDeps(Object.fromEntries(Object.entries(spec).filter(([k]) => k !== ".")), visit);
    } else {
      visit(name, spec);
    }
  }
}

/**
 * Names declared by package.json text; empty set for null (file absent).
 * @param {string | null} text
 */
export function dependencyNames(text) {
  if (text === null || text === undefined) return new Set();
  return dependencyInfo(parsePackageJson(text)).names;
}

/**
 * Compare one package.json between base and head (the SAME file at base, not
 * anything else on main). A dependency counts as new when its name is in head
 * but not in this file at base, and it is not the name of a workspace package
 * on main. A new package.json has no base, so every name in it is new.
 *
 * @param {object} args
 * @param {string | null} args.baseText  package.json text at the base SHA (null if the file is new)
 * @param {string | null} args.headText  package.json text at the head SHA
 * @param {Set<string>} [args.workspaceNames] names of the workspace packages on main
 * @returns {{ added: string[], nonRegistry: string[], fields: string[] }}
 */
export function newDependencies({ baseText, headText, workspaceNames = new Set() }) {
  if (headText === null || headText === undefined) throw new Error("package.json could not be read at the head commit");
  const headPkg = parsePackageJson(headText);
  const basePkg = baseText == null ? {} : parsePackageJson(baseText);
  const head = dependencyInfo(headPkg);
  const baseInfo = dependencyInfo(basePkg);
  const added = [...head.names].filter((n) => !baseInfo.names.has(n) && !workspaceNames.has(n)).sort();
  const nonRegistry = [...head.nonRegistry.entries()]
    .filter(([name, spec]) => baseInfo.nonRegistry.get(name) !== spec)
    .map(([name, spec]) => `${name}@${spec}`)
    .sort();
  const fields = SENSITIVE_FIELDS.filter((f) => canonical(headPkg[f]) !== canonical(basePkg[f]));
  return { added, nonRegistry, fields };
}

/** Order-independent JSON for objects (arrays keep their order). */
export function canonical(value) {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
    .join(",")}}`;
}

/**
 * Workspace package names from many package.json texts (main's tree): each
 * package's own "name". These are local code, so depending on one is not a new
 * third-party dependency. Dependency names declared elsewhere on main do NOT
 * count: each package.json is compared with its own base.
 * @param {Iterable<string>} texts
 */
export function workspaceNamesFrom(texts) {
  const known = new Set();
  for (const text of texts) {
    try {
      const pkg = parsePackageJson(text);
      if (typeof pkg.name === "string") known.add(pkg.name);
    } catch {
      // A broken package.json on main adds no names (stricter, not looser).
    }
  }
  return known;
}

/** Host of a lockfile "resolved" value: URL host, or a tag for non-URL forms. */
export function resolvedHost(resolved) {
  if (typeof resolved !== "string") return "(none)";
  try {
    const u = new URL(resolved);
    if (u.protocol === "http:" || u.protocol === "https:") return `${u.protocol}//${u.host}`;
    return `${u.protocol}${u.host}`;
  } catch {
    return `(path) ${resolved}`;
  }
}

function lockPackages(text, which) {
  const lock = parsePackageJson(text);
  if (!lock.packages || typeof lock.packages !== "object" || Array.isArray(lock.packages)) {
    throw new Error(`${which} lockfile has no "packages" map (lockfileVersion 2 or 3 expected)`);
  }
  return lock.packages;
}

/**
 * Compare a package-lock.json between base and head, as JSON data only.
 * Tier B findings:
 *   - an installed package entry (a key with node_modules/) that base lacks,
 *     unless it is a workspace link ("link": true to a path inside the repo);
 *   - an existing entry whose "resolved" host or "integrity" changed (a
 *     version bump changes integrity too, so it is Tier B as well).
 * Removed entries are fine.
 * @param {{ baseText: string | null, headText: string | null }} args
 * @returns {{ added: string[], changed: string[] }}
 */
export function lockfileChanges({ baseText, headText }) {
  if (headText === null || headText === undefined) throw new Error("lockfile could not be read at the head commit");
  const head = lockPackages(headText, "head");
  const base = baseText == null ? {} : lockPackages(baseText, "base");
  const added = [];
  const changed = [];
  for (const [key, entry] of Object.entries(head)) {
    if (key === "" || !entry || typeof entry !== "object") continue;
    const installed = /(^|\/)node_modules\//.test(key);
    const isLink = entry.link === true;
    if (isLink) {
      const r = entry.resolved;
      if (typeof r !== "string" || r.startsWith("/") || r.split("/").includes("..") || /^[a-z][a-z0-9+.-]*:/i.test(r)) {
        changed.push(`${key}: link to ${String(r)}`);
      }
      continue;
    }
    if (!installed) continue; // a workspace directory's own entry (local code)
    const old = base[key];
    if (!old || typeof old !== "object") {
      added.push(`${key}${entry.version ? `@${entry.version}` : ""}`);
      continue;
    }
    if (resolvedHost(old.resolved) !== resolvedHost(entry.resolved)) {
      changed.push(`${key}: resolved ${resolvedHost(old.resolved)} -> ${resolvedHost(entry.resolved)}`);
    } else if ((old.integrity ?? null) !== (entry.integrity ?? null)) {
      changed.push(`${key}: integrity changed${old.version !== entry.version ? ` (${old.version} -> ${entry.version})` : " (same version)"}`);
    }
  }
  return { added: added.sort(), changed: changed.sort() };
}

/** Whether a repository path is a package.json (any depth, not in node_modules). */
export function isPackageJson(path) {
  return /(^|\/)package\.json$/.test(path) && !/(^|\/)node_modules\//.test(path);
}
