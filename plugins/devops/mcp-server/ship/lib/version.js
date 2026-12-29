/**
 * @module ship/lib/version
 * @description Version file detection, reading, bumping, and verification.
 */

import { eolOf } from "./eol.js";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { resolveGitRoot } from "./resolve-root.js";

/** npm and Windows editors accept a BOM in front of a JSON file, JSON.parse does not. */
const parseJson = (text) => JSON.parse(text.replace(/^\uFEFF/, ""));

/** `obj` written the way `raw` was: BOM, line ends and indent stay, so a bump changes one line and not the file. */
function jsonLike(raw, obj) {
  const indent = /^\uFEFF?\s*[{[]\r?\n([ \t]+)\S/.exec(raw)?.[1] || 2;
  const text = JSON.stringify(obj, null, indent) + "\n";
  return (raw.startsWith("\uFEFF") ? "\uFEFF" : "") + text.replace(/\n/g, eolOf(raw));
}

/**
 * First released version heading of a changelog. `## [Unreleased]` (Keep a
 * Changelog) is a placeholder, not a version — matching it first made every
 * such changelog read as a version mismatch. Returns a match-shaped array
 * (`[full, version]`) or null.
 */
export function firstChangelogRelease(content) {
  for (const m of content.matchAll(/##\s*\[([^\]]+)\]/g)) {
    if (m[1].trim().toLowerCase() !== "unreleased") return m;
  }
  return null;
}

/**
 * Detect project type: 'plugin', 'npm', or 'marketplace'.
 * Marketplace is a fallback for repos that only have marketplace.json
 * (e.g. the plugin's own repository with no root-level plugin.json).
 */
export function detectProjectType(cwd = process.cwd()) {
  try {
    readFileSync(join(cwd, ".claude-plugin", "plugin.json"), "utf8");
    return "plugin";
  } catch {
    try {
      const pkg = parseJson(readFileSync(join(cwd, "package.json"), "utf8"));
      if (pkg.version) return "npm";
    } catch { /* skip */ }
    try {
      readFileSync(join(cwd, ".claude-plugin", "marketplace.json"), "utf8");
      return "marketplace";
    } catch {
      return null;
    }
  }
}

/**
 * Home Assistant / HACS integration manifest: the first
 * `custom_components/<domain>/manifest.json` carrying a string `"version"`.
 * Returns the repo-relative posix path or null.
 */
export function detectHaManifest(cwd = process.cwd()) {
  try {
    const base = join(cwd, "custom_components");
    for (const d of readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      try {
        const raw = parseJson(readFileSync(join(base, d.name, "manifest.json"), "utf8"));
        if (typeof raw.version === "string") return `custom_components/${d.name}/manifest.json`;
      } catch { /* no manifest here */ }
    }
  } catch { /* no custom_components */ }
  return null;
}

/**
 * Read the current version from the source of truth. Built-in manifests win;
 * only when none exists does it fall back to the first declared `versionFiles`
 * entry, then to a Home Assistant integration manifest.
 */
export function readVersion(cwd = process.cwd(), versionFiles = []) {
  const type = detectProjectType(cwd);
  if (type === "plugin") {
    const raw = parseJson(readFileSync(join(cwd, ".claude-plugin", "plugin.json"), "utf8"));
    return { version: raw.version, type, file: ".claude-plugin/plugin.json" };
  }
  if (type === "npm") {
    const raw = parseJson(readFileSync(join(cwd, "package.json"), "utf8"));
    return { version: raw.version, type, file: "package.json" };
  }
  if (type === "marketplace") {
    const raw = parseJson(readFileSync(join(cwd, ".claude-plugin", "marketplace.json"), "utf8"));
    return { version: raw.metadata.version, type, file: ".claude-plugin/marketplace.json" };
  }
  if (Array.isArray(versionFiles) && versionFiles.length > 0) {
    const r = readDeclaredVersion(versionFiles[0], cwd);
    if (r.found) return { version: r.found, type: "declared", file: versionFiles[0].path };
  }
  const ha = detectHaManifest(cwd);
  if (ha) {
    const raw = parseJson(readFileSync(join(cwd, ha), "utf8"));
    return { version: raw.version, type: "home-assistant", file: ha };
  }
  return { version: null, type: null, file: null };
}

/**
 * Compute the next version given a bump type.
 */
export function bumpVersion(current, bump) {
  if (bump === "none") return current;
  // Validate strict MAJOR.MINOR.PATCH before arithmetic. A non-semver input
  // (e.g. "1.2", "1.2.3-rc1", undefined) would otherwise split into NaN and
  // silently produce a garbage tag like "NaN.0.0" that ships downstream.
  if (typeof current !== "string" || !/^\d+\.\d+\.\d+$/.test(current)) {
    throw new Error(
      `bumpVersion: refusing to bump invalid version "${current}" — expected strict MAJOR.MINOR.PATCH (all numeric)`
    );
  }
  const [major, minor, patch] = current.split(".").map(Number);
  switch (bump) {
    case "major": return `${major + 1}.0.0`;
    case "minor": return `${major}.${minor + 1}.0`;
    case "patch": return `${major}.${minor}.${patch + 1}`;
    default: return current;
  }
}

/**
 * Update all version files. Returns list of { file, updated } objects.
 */
export function updateVersionFiles(oldVersion, newVersion, cwd = process.cwd(), versionFiles = []) {
  const type = detectProjectType(cwd);
  const results = [];

  const updateJson = (relPath, field = "version") => {
    const absPath = join(cwd, relPath);
    try {
      const raw = readFileSync(absPath, "utf8");
      const obj = parseJson(raw);
      const nested = field.split(".");
      let target = obj;
      for (let i = 0; i < nested.length - 1; i++) target = target[nested[i]];
      const key = nested[nested.length - 1];
      if (target[key] === newVersion) {
        results.push({ file: relPath, updated: false, reason: "already up to date" });
      } else if (typeof target[key] === "string") {
        // Force-set to newVersion regardless of current value.
        // Prevents silent drift when a satellite file is already out of sync.
        target[key] = newVersion;
        writeFileSync(absPath, jsonLike(raw, obj));
        results.push({ file: relPath, updated: true });
      } else {
        results.push({ file: relPath, updated: false, reason: "field missing or not a string" });
      }
    } catch {
      results.push({ file: relPath, updated: false, reason: "not found" });
    }
  };

  // npm keeps the project's version twice in its lock file; left behind, it drifts with every
  // ship and a later ship that declares the lock file fails preflight on it.
  const updateNpmLock = (relPath) => {
    const absPath = join(cwd, relPath);
    try {
      const raw = readFileSync(absPath, "utf8");
      const obj = parseJson(raw);
      let changed = false;
      for (const target of [obj, obj.packages?.[""]]) {
        if (typeof target?.version !== "string" || target.version === newVersion) continue;
        target.version = newVersion;
        changed = true;
      }
      if (!changed) return;
      writeFileSync(absPath, jsonLike(raw, obj));
      results.push({ file: relPath, updated: true });
    } catch { /* no lock file, or none npm wrote */ }
  };

  const updatePackageJson = () => {
    updateJson("package.json");
    updateNpmLock("package-lock.json");
    updateNpmLock("npm-shrinkwrap.json");
  };

  const updateReadme = () => {
    const absPath = join(cwd, "README.md");
    try {
      const content = readFileSync(absPath, "utf8");
      // Generic pattern — matches any version, not just oldVersion.
      // Prevents silent drift when README is already out of sync.
      const re = /\*\*Version:\s*[^\s*]+\*\*/;
      const updated = content.replace(re, `**Version: ${newVersion}**`);
      if (updated !== content) {
        writeFileSync(absPath, updated);
        results.push({ file: "README.md", updated: true });
      } else {
        results.push({ file: "README.md", updated: false, reason: "pattern not found or already up to date" });
      }
    } catch {
      results.push({ file: "README.md", updated: false, reason: "not found" });
    }
  };

  const updateMarketplacePlugins = () => {
    const absPath = join(cwd, ".claude-plugin", "marketplace.json");
    try {
      const raw = readFileSync(absPath, "utf8");
      const obj = parseJson(raw);
      if (Array.isArray(obj.plugins)) {
        let changed = false;
        for (const p of obj.plugins) {
          if (typeof p.version === "string" && p.version !== newVersion) {
            p.version = newVersion;
            changed = true;
          }
        }
        if (changed) {
          writeFileSync(absPath, jsonLike(raw, obj));
          results.push({ file: ".claude-plugin/marketplace.json (plugins[])", updated: true });
        }
      }
    } catch { /* marketplace.json missing or no plugins array — skip */ }
  };

  // Update nested plugin.json files referenced by marketplace.json plugins[*].source
  const updateNestedPluginJsonFiles = () => {
    try {
      const mktRaw = readFileSync(join(cwd, ".claude-plugin", "marketplace.json"), "utf8");
      const mkt = parseJson(mktRaw);
      if (Array.isArray(mkt.plugins)) {
        for (const p of mkt.plugins) {
          if (p.source) {
            updateJson(join(p.source, ".claude-plugin", "plugin.json"));
          }
        }
      }
    } catch { /* skip */ }
  };

  // Source of truth
  if (type === "plugin") {
    updateJson(".claude-plugin/plugin.json");
    updateJson(".claude-plugin/marketplace.json", "metadata.version");
    updateMarketplacePlugins();
    updatePackageJson();
  } else if (type === "npm") {
    updatePackageJson();
  } else if (type === "marketplace") {
    updateJson(".claude-plugin/marketplace.json", "metadata.version");
    updateMarketplacePlugins();
    updateNestedPluginJsonFiles();
  } else {
    const ha = detectHaManifest(cwd);
    if (ha && !versionFiles.some((e) => e.path === ha)) updateJson(ha);
  }

  updateReadme();

  // ── Repo-root sweep (plugin-dev scenario) ──────────────────────────
  // When the MCP server CWD is a subdirectory of the git repo (e.g.
  // plugins/devops/), version files at the repo root
  // (README.md, marketplace.json) are outside CWD scope.
  // This sweep updates them without affecting consumer projects where
  // gitRoot === cwd.
  const gitRoot = resolveGitRoot(cwd);
  if (gitRoot && resolve(gitRoot) !== resolve(cwd)) {
    // README.md at repo root
    try {
      const content = readFileSync(join(gitRoot, "README.md"), "utf8");
      const re = /\*\*Version:\s*[^\s*]+\*\*/;
      const replaced = content.replace(re, `**Version: ${newVersion}**`);
      if (replaced !== content) {
        writeFileSync(join(gitRoot, "README.md"), replaced);
        results.push({ file: "(repo-root) README.md", updated: true });
      }
    } catch { /* no README at repo root — skip */ }

    // marketplace.json at repo root (metadata.version + plugins[*].version)
    const mktPath = join(gitRoot, ".claude-plugin", "marketplace.json");
    try {
      const raw = readFileSync(mktPath, "utf8");
      const obj = parseJson(raw);
      let changed = false;
      if (typeof obj.metadata?.version === "string" && obj.metadata.version !== newVersion) {
        obj.metadata.version = newVersion;
        changed = true;
      }
      if (Array.isArray(obj.plugins)) {
        for (const p of obj.plugins) {
          if (typeof p.version === "string" && p.version !== newVersion) {
            p.version = newVersion;
            changed = true;
          }
        }
      }
      if (changed) {
        writeFileSync(mktPath, jsonLike(raw, obj));
        results.push({ file: "(repo-root) .claude-plugin/marketplace.json", updated: true });
      }
    } catch { /* no marketplace.json at repo root — skip */ }
  }

  for (const entry of versionFiles) results.push(updateDeclaredVersionFile(entry, newVersion, cwd));

  return results;
}

/**
 * Version files a project declares on top of the built-in ones (#941) — e.g.
 * a `version.ts` with `APP_VERSION`. An entry is `{ path, key }` (a JSON file,
 * dotted key) or `{ path, pattern }` (a regex source whose FIRST capture group
 * is the version). Paths are relative to cwd.
 */
function readDeclaredVersion({ path: relPath, key, pattern }, cwd) {
  const absPath = resolve(cwd, relPath);
  const rel = relative(resolve(cwd), absPath);
  if (rel === ".." || /^\.\.[\\/]/.test(rel) || isAbsolute(rel)) {
    return { error: "path outside the project" };
  }
  let content;
  try { content = readFileSync(absPath, "utf8"); } catch { return { error: "not found" }; }
  if (key) {
    let obj;
    try { obj = parseJson(content); } catch { return { error: "not valid JSON" }; }
    const nested = key.split(".");
    let target = obj;
    for (let i = 0; i < nested.length - 1; i++) target = target?.[nested[i]];
    const last = nested[nested.length - 1];
    if (!target || typeof target[last] !== "string") return { error: `key '${key}' missing or not a string` };
    return {
      found: target[last],
      write: (v) => { target[last] = v; writeFileSync(absPath, jsonLike(content, obj)); },
    };
  }
  if (pattern) {
    let re;
    // `d` gives the capture group's own offset — searching for its text inside
    // the match could hit an earlier, identical substring.
    try { re = new RegExp(pattern, "d"); } catch { return { error: "invalid pattern" }; }
    const m = re.exec(content);
    if (!m || m[1] === undefined) return { error: "pattern not found" };
    const start = m.indices[1][0];
    return {
      found: m[1],
      write: (v) => writeFileSync(absPath, content.slice(0, start) + v + content.slice(start + m[1].length)),
    };
  }
  return { error: "entry needs key or pattern" };
}

function updateDeclaredVersionFile(entry, newVersion, cwd) {
  const file = entry.path;
  const r = readDeclaredVersion(entry, cwd);
  if (r.error) return { file, updated: false, declared: true, reason: r.error };
  if (r.found === newVersion) return { file, updated: false, declared: true, reason: "already up to date" };
  r.write(newVersion);
  return { file, updated: true, declared: true };
}

/**
 * Verify all version files match the expected version.
 * Returns { consistent, mismatches }.
 */
export function verifyVersionFiles(expectedVersion, cwd = process.cwd(), versionFiles = []) {
  const type = detectProjectType(cwd);
  const mismatches = [];

  const checkJson = (relPath, field = "version") => {
    try {
      const obj = parseJson(readFileSync(join(cwd, relPath), "utf8"));
      const nested = field.split(".");
      let val = obj;
      for (const k of nested) val = val[k];
      if (val !== expectedVersion) {
        mismatches.push({ file: relPath, expected: expectedVersion, found: val });
      }
    } catch { /* skip missing files */ }
  };

  const checkReadme = () => {
    try {
      const content = readFileSync(join(cwd, "README.md"), "utf8");
      const match = content.match(/\*\*Version:\s*([^\s*]+)\*\*/);
      if (match && match[1] !== expectedVersion) {
        mismatches.push({ file: "README.md", expected: expectedVersion, found: match[1] });
      } else if (!match) {
        mismatches.push({ file: "README.md", expected: expectedVersion, found: "(no badge)" });
      }
    } catch { /* skip */ }
  };

  const checkChangelog = () => {
    try {
      const content = readFileSync(join(cwd, "CHANGELOG.md"), "utf8");
      const match = firstChangelogRelease(content);
      if (match && match[1] !== expectedVersion) {
        mismatches.push({ file: "CHANGELOG.md", expected: expectedVersion, found: match[1] });
      }
    } catch {
      // Only report missing if the sweep won't check it at repo root
      const gitRoot = resolveGitRoot(cwd);
      if (!gitRoot || resolve(gitRoot) === resolve(cwd)) {
        mismatches.push({ file: "CHANGELOG.md", expected: "file to exist", found: "(missing)" });
      }
    }
  };

  const checkMarketplacePlugins = () => {
    try {
      const obj = parseJson(readFileSync(join(cwd, ".claude-plugin", "marketplace.json"), "utf8"));
      if (Array.isArray(obj.plugins)) {
        for (let i = 0; i < obj.plugins.length; i++) {
          const v = obj.plugins[i].version;
          if (typeof v === "string" && v !== expectedVersion) {
            mismatches.push({
              file: `.claude-plugin/marketplace.json (plugins[${i}])`,
              expected: expectedVersion,
              found: v,
            });
          }
        }
      }
    } catch { /* skip */ }
  };

  const checkNestedPluginJsonFiles = () => {
    try {
      const mkt = parseJson(readFileSync(join(cwd, ".claude-plugin", "marketplace.json"), "utf8"));
      if (Array.isArray(mkt.plugins)) {
        for (const p of mkt.plugins) {
          if (p.source) {
            checkJson(join(p.source, ".claude-plugin", "plugin.json"));
          }
        }
      }
    } catch { /* skip */ }
  };

  if (type === "plugin") {
    checkJson(".claude-plugin/plugin.json");
    checkJson(".claude-plugin/marketplace.json", "metadata.version");
    checkMarketplacePlugins();
    checkJson("package.json");
  } else if (type === "npm") {
    checkJson("package.json");
  } else if (type === "marketplace") {
    checkJson(".claude-plugin/marketplace.json", "metadata.version");
    checkMarketplacePlugins();
    checkNestedPluginJsonFiles();
  } else {
    const ha = detectHaManifest(cwd);
    if (ha && !versionFiles.some((e) => e.path === ha)) checkJson(ha);
  }

  checkReadme();
  checkChangelog();

  // ── Repo-root sweep (plugin-dev scenario) ──────────────────────────
  const gitRoot = resolveGitRoot(cwd);
  if (gitRoot && resolve(gitRoot) !== resolve(cwd)) {
    // README.md at repo root
    try {
      const content = readFileSync(join(gitRoot, "README.md"), "utf8");
      const match = content.match(/\*\*Version:\s*([^\s*]+)\*\*/);
      if (match && match[1] !== expectedVersion) {
        mismatches.push({ file: "(repo-root) README.md", expected: expectedVersion, found: match[1] });
      } else if (!match) {
        mismatches.push({ file: "(repo-root) README.md", expected: expectedVersion, found: "(no badge)" });
      }
    } catch { /* skip */ }

    // marketplace.json at repo root
    try {
      const obj = parseJson(readFileSync(join(gitRoot, ".claude-plugin", "marketplace.json"), "utf8"));
      if (typeof obj.metadata?.version === "string" && obj.metadata.version !== expectedVersion) {
        mismatches.push({ file: "(repo-root) .claude-plugin/marketplace.json (metadata)", expected: expectedVersion, found: obj.metadata.version });
      }
      if (Array.isArray(obj.plugins)) {
        for (let i = 0; i < obj.plugins.length; i++) {
          const v = obj.plugins[i].version;
          if (typeof v === "string" && v !== expectedVersion) {
            mismatches.push({ file: `(repo-root) .claude-plugin/marketplace.json (plugins[${i}])`, expected: expectedVersion, found: v });
          }
        }
      }
    } catch { /* skip */ }

    // CHANGELOG.md at repo root
    try {
      const content = readFileSync(join(gitRoot, "CHANGELOG.md"), "utf8");
      const match = firstChangelogRelease(content);
      if (match && match[1] !== expectedVersion) {
        mismatches.push({ file: "(repo-root) CHANGELOG.md", expected: expectedVersion, found: match[1] });
      }
    } catch { /* skip */ }
  }

  // Declared files are never skipped: a missing one is a mismatch too (#941).
  for (const entry of versionFiles) {
    const r = readDeclaredVersion(entry, cwd);
    if (r.error) mismatches.push({ file: entry.path, expected: expectedVersion, found: `(${r.error})` });
    else if (r.found !== expectedVersion) mismatches.push({ file: entry.path, expected: expectedVersion, found: r.found });
  }

  return { consistent: mismatches.length === 0, mismatches };
}
