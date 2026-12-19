// Dependency-name comparison for package.json files, treated purely as data.
// Nothing here installs, resolves or executes anything from a package.json.

export const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundleDependencies",
  "bundledDependencies",
  "overrides"
];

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
 * Compare one package.json between base and head.
 * A dependency counts as new when its name is in head but not in the same
 * file at base, not declared by any package.json on main, and not the name of
 * a workspace package (on main or added by this PR).
 *
 * @param {object} args
 * @param {string | null} args.baseText  package.json text at the base SHA (null if absent)
 * @param {string | null} args.headText  package.json text at the head SHA (null if deleted)
 * @param {Set<string>} [args.knownNames] names declared anywhere on main, plus workspace package names
 * @returns {{ added: string[], nonRegistry: string[] }}
 */
export function newDependencies({ baseText, headText, knownNames = new Set() }) {
  if (headText === null || headText === undefined) return { added: [], nonRegistry: [] };
  const head = dependencyInfo(parsePackageJson(headText));
  const baseInfo = baseText == null ? { names: new Set(), nonRegistry: new Map() } : dependencyInfo(parsePackageJson(baseText));
  const added = [...head.names].filter((n) => !baseInfo.names.has(n) && !knownNames.has(n)).sort();
  const nonRegistry = [...head.nonRegistry.entries()]
    .filter(([name, spec]) => baseInfo.nonRegistry.get(name) !== spec)
    .map(([name, spec]) => `${name}@${spec}`)
    .sort();
  return { added, nonRegistry };
}

/**
 * Collect known names from many package.json texts (main's tree): every
 * declared dependency name and every package "name".
 * @param {Iterable<string>} texts
 */
export function knownNamesFrom(texts) {
  const known = new Set();
  for (const text of texts) {
    try {
      const pkg = parsePackageJson(text);
      if (typeof pkg.name === "string") known.add(pkg.name);
      for (const n of dependencyInfo(pkg).names) known.add(n);
    } catch {
      // A broken package.json on main adds no names (stricter, not looser).
    }
  }
  return known;
}

/** Whether a repository path is a package.json (any depth, not in node_modules). */
export function isPackageJson(path) {
  return /(^|\/)package\.json$/.test(path) && !/(^|\/)node_modules\//.test(path);
}
