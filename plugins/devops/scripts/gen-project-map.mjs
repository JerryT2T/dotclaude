#!/usr/bin/env node
/**
 * @script gen-project-map
 * @version 0.4.0
 * @plugin devops
 * @description Generates .claude/project-map.md from git-tracked files.
 *   Produces a compact directory tree with file counts and key-file highlights.
 *   Called by ship_build and project-setup; can also be run standalone.
 *
 *   The map title uses a STABLE project name (issue #303): `package.json`
 *   `name` of the main checkout, else the main checkout's directory name
 *   (parent of `git rev-parse --git-common-dir`), and only for non-git,
 *   non-npm trees the basename of the given root. Regenerating from inside a
 *   harness worktree (`.claude/worktrees/<random-slug>/`) therefore never
 *   stamps the slug into the committed file.
 *
 *   Optional one-line directory hints (deterministic, no LLM): a JSON object
 *   `{ "<dir path or dir name>": "<one line>" }` in `.claude/project-map.hints.json`
 *   (project root, else the main checkout). A full path (`plugins/devops/hooks`)
 *   wins over a bare directory name (`hooks`), which wins over the generic
 *   DIR_HINTS below.
 *
 *   Usage: node scripts/gen-project-map.mjs [--check] [--out <file>] [project-root]
 *   --check       writes nothing; exits 1 when the map file is missing or stale.
 *   --out <file>  renders to <file> instead of <project-root>/.claude/project-map.md
 *                 (also `--out=<file>`). The token guard uses it when the map is
 *                 git-tracked, so a search never dirties the working tree.
 */

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";

const args = process.argv.slice(2);
const checkMode = args.includes("--check");
let outArg = null;
const positional = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--out") outArg = args[++i] || null;
  else if (a.startsWith("--out=")) outArg = a.slice("--out=".length) || null;
  else if (!a.startsWith("--")) positional.push(a);
}
const projectRoot = positional[0] || process.cwd();

// ── Well-known directory descriptions ──────────────────────────────────────

const DIR_HINTS = {
  src: "Source code",
  lib: "Library code",
  app: "Application code",
  apps: "Application packages",
  packages: "Monorepo packages",
  components: "UI components",
  pages: "Page routes",
  views: "View templates",
  routes: "Route handlers",
  api: "API endpoints",
  services: "Service layer",
  utils: "Utilities",
  helpers: "Helper functions",
  hooks: "Hooks / lifecycle",
  middleware: "Middleware",
  models: "Data models",
  types: "Type definitions",
  interfaces: "Interfaces",
  config: "Configuration",
  scripts: "Build / utility scripts",
  test: "Tests",
  tests: "Tests",
  __tests__: "Tests",
  spec: "Test specs",
  fixtures: "Test fixtures",
  mocks: "Test mocks",
  docs: "Documentation",
  doc: "Documentation",
  public: "Static assets (public)",
  static: "Static assets",
  assets: "Assets (images, fonts, etc.)",
  styles: "Stylesheets",
  css: "Stylesheets",
  templates: "Templates",
  migrations: "Database migrations",
  seeds: "Database seeds",
  prisma: "Prisma schema & migrations",
  ".claude": "Claude Code config",
  ".github": "GitHub workflows & config",
  ".vscode": "VS Code settings",
  plugins: "Plugins",
  agents: "Agent definitions",
  skills: "Skill definitions",
  "deep-knowledge": "Reference docs",
  dist: "Build output",
  build: "Build output",
  out: "Build output",
  bin: "Executables",
  cmd: "CLI commands",
  internal: "Internal packages",
  pkg: "Packages",
  vendor: "Vendored dependencies",
};

// ── Well-known key files ───────────────────────────────────────────────────

const KEY_FILES = [
  "package.json",
  "tsconfig.json",
  "vite.config.ts",
  "vite.config.js",
  "next.config.js",
  "next.config.ts",
  "nuxt.config.ts",
  "webpack.config.js",
  "rollup.config.js",
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
  "requirements.txt",
  "Pipfile",
  "Gemfile",
  "pom.xml",
  "build.gradle",
  "CMakeLists.txt",
  "Makefile",
  "Dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  ".env.example",
  "CLAUDE.md",
  ".claudeignore",
  "CHANGELOG.md",
];

// ── Helpers ────────────────────────────────────────────────────────────────

function gitFiles(cwd) {
  try {
    // -z: without it git quotes and octal-escapes every path with an umlaut
    // (`"src/Gr\303\266…"`). maxBuffer: the 1 MB default ends a large repo with no map.
    const out = execSync("git ls-files -z", { windowsHide: true,
      cwd,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 256 * 1024 * 1024,
    });
    return out.split("\0").filter((f) => f);
  } catch {
    return [];
  }
}

/**
 * Main checkout directory for `cwd`: the parent of the common git dir. For a
 * linked worktree under `.claude/worktrees/<slug>/` that is the repo the
 * worktree belongs to, for the main checkout it is `cwd` itself. Non-git →
 * `cwd` unchanged.
 */
function mainCheckoutDir(cwd) {
  try {
    const common = execSync("git rev-parse --path-format=absolute --git-common-dir", { windowsHide: true,
      cwd,
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    // `--path-format=absolute` needs git ≥ 2.31; older versions print a
    // cwd-relative path (".git"), which resolve() anchors correctly either way.
    if (common) return dirname(resolve(cwd, common));
  } catch {
    /* not a git repo, or git missing — fall through */
  }
  return cwd;
}

/**
 * Stable, human-meaningful project name for the map header (issue #303).
 * Order: package.json `name` (main checkout, then root) → main checkout
 * basename → basename(root).
 */
function resolveProjectName(root) {
  const mainRoot = mainCheckoutDir(root);
  for (const dir of mainRoot === root ? [root] : [mainRoot, root]) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg && typeof pkg.name === "string" && pkg.name.trim()) return pkg.name.trim();
    } catch {
      /* no package.json here, or unparsable — next source */
    }
  }
  return basename(mainRoot) || basename(root);
}

function buildTree(files) {
  // dir → { files: [basename], subdirs: Set<string> }
  const dirs = new Map();

  for (const f of files) {
    const dir = dirname(f) === "." ? "." : dirname(f);
    if (!dirs.has(dir)) dirs.set(dir, { files: [], subdirs: new Set() });
    dirs.get(dir).files.push(basename(f));

    // register parent chain
    const parts = dir.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      const child = parts[i];
      if (!dirs.has(parent))
        dirs.set(parent, { files: [], subdirs: new Set() });
      dirs.get(parent).subdirs.add(child);
    }
    // root knows top-level dirs
    if (parts.length >= 1 && dir !== ".") {
      if (!dirs.has(".")) dirs.set(".", { files: [], subdirs: new Set() });
      dirs.get(".").subdirs.add(parts[0]);
    }
  }

  return dirs;
}

function totalFilesUnder(dirs, prefix) {
  let count = 0;
  for (const [dir, data] of dirs) {
    if (dir === prefix || dir.startsWith(prefix + "/")) {
      count += data.files.length;
    }
  }
  return count;
}

/** Project-specific hints; unreadable or malformed file = no hints. */
function loadProjectHints(root) {
  for (const dir of [root, mainCheckoutDir(root)]) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, ".claude", "project-map.hints.json"), "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const hints = new Map();
      for (const [k, v] of Object.entries(raw)) {
        const text = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
        if (text) hints.set(k.replace(/^\.?\/+|\/+$/g, ""), text);
      }
      return hints;
    } catch {
      /* absent or unparsable — next source */
    }
  }
  return new Map();
}

function hintFor(dirName, fullPath, projectHints) {
  return projectHints.get(fullPath) || projectHints.get(dirName) || DIR_HINTS[dirName] || null;
}

function renderTree(dirs, projectHints, maxDepth = 3) {
  const lines = [];

  function walk(prefix, depth, indent) {
    if (depth > maxDepth) return;
    const entry = dirs.get(prefix);
    if (!entry) return;

    const sortedSubs = [...entry.subdirs].sort();
    for (const sub of sortedSubs) {
      const fullPath = prefix === "." ? sub : `${prefix}/${sub}`;
      const count = totalFilesUnder(dirs, fullPath);
      if (count === 0) continue;

      const hint = hintFor(sub, fullPath, projectHints);
      const desc = hint ? ` — ${hint}` : "";
      lines.push(`${indent}${sub}/  (${count})${desc}`);
      walk(fullPath, depth + 1, indent + "  ");
    }
  }

  walk(".", 1, "");
  return lines;
}

function detectKeyFiles(files) {
  const rootFiles = files.filter((f) => !f.includes("/"));
  return KEY_FILES.filter((kf) => rootFiles.includes(kf));
}

function detectEntryPoints(files) {
  const candidates = [
    "src/index.ts",
    "src/index.js",
    "src/main.ts",
    "src/main.js",
    "src/app.ts",
    "src/app.js",
    "src/App.tsx",
    "src/App.vue",
    "app/page.tsx",
    "app/layout.tsx",
    "pages/index.tsx",
    "pages/index.js",
    "main.go",
    "cmd/main.go",
    "src/main.rs",
    "src/lib.rs",
    "app.py",
    "main.py",
    "manage.py",
  ];
  return candidates.filter((c) => files.includes(c));
}

// ── Main ───────────────────────────────────────────────────────────────────

function generate() {
  const files = gitFiles(projectRoot);
  if (!files.length) {
    console.error("[gen-project-map] No git-tracked files found in", projectRoot);
    process.exit(1);
  }

  const dirs = buildTree(files);
  const tree = renderTree(dirs, loadProjectHints(projectRoot));
  const keyFiles = detectKeyFiles(files);
  const entryPoints = detectEntryPoints(files);

  const sections = [
    "<!-- AUTO-GENERATED by scripts/gen-project-map.mjs — do not edit manually -->",
    `# Project Map — ${resolveProjectName(projectRoot)}`,
    "",
    `${files.length} tracked files.`,
    "",
    "## Structure",
    "```",
    ...tree,
    "```",
  ];

  if (keyFiles.length) {
    sections.push("", "## Key Files", ...keyFiles.map((f) => `- \`${f}\``));
  }

  if (entryPoints.length) {
    sections.push(
      "",
      "## Entry Points",
      ...entryPoints.map((f) => `- \`${f}\``),
    );
  }

  sections.push("");

  const content = sections.join("\n");

  // Write to .claude/project-map.md, or to --out <file>
  const outPath = outArg ? resolve(outArg) : join(projectRoot, ".claude", "project-map.md");
  const outDir = dirname(outPath);
  if (!checkMode && !existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  const existing = (() => {
    try {
      return readFileSync(outPath, "utf8");
    } catch {
      return null;
    }
  })();

  // A map somebody wrote by hand is theirs, not ours to replace.
  if (existing?.trim() && !/AUTO-GENERATED/.test(existing.slice(0, 300))) {
    console.error("[gen-project-map] project-map.md is hand-written (no AUTO-GENERATED line) — left alone");
    return false;
  }

  if (checkMode) {
    if (existing === content) return false;
    console.error("[gen-project-map] project-map.md is stale or missing");
    process.exit(1);
  }

  if (existing === content) {
    console.error("[gen-project-map] project-map.md is up-to-date");
    return false;
  }

  writeFileSync(outPath, content, "utf8");
  console.error(
    `[gen-project-map] project-map.md generated (${files.length} files, ${tree.length} dirs)`,
  );
  return true;
}

generate();
