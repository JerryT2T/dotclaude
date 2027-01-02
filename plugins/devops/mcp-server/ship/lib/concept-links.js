/**
 * @module ship/lib/concept-links
 * @description Files of a ship that hold the claude.ai address of a concept page although the repo is
 *   not private (#1490). The page stays private, its address and title would be public for good.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { gitTry } from "./git.js";

const require = createRequire(import.meta.url);
const LINK = /https:\/\/claude\.ai\/(?:code\/)?artifact\//;
const RECORD = /\.artifact\.json$/;

/**
 * @param {{cwd:string, range:string, local?:string[], isPrivate?:(cwd:string)=>boolean}} o
 *   `range`: the ship's commits (`origin/main...HEAD`); `local`: modified and untracked paths
 * @returns {string[]}
 */
export function privateConceptLinks({ cwd, range, local = [], isPrivate }) {
  // Every commit counts, also a file a later one removed: the history is pushed too.
  const added = (gitTry(["log", "--format=", "--name-only", "--diff-filter=AM", range.replace("...", "..")], { cwd }) || "").split("\n");
  const names = [...new Set([...added, ...local])].filter((f) => RECORD.test(f));
  if (!names.length) return [];
  const inCommits = (f) => LINK.test(gitTry(["log", "-p", "--format=", range.replace("...", ".."), "--", f], { cwd }) || "");
  const onDisk = (f) => { try { return LINK.test(readFileSync(join(cwd, f), "utf8")); } catch { return false; } };
  const hits = names.filter((f) => inCommits(f) || onDisk(f));
  if (!hits.length) return [];
  const known = isPrivate || require("../../../scripts/lib/repo-visibility.js").isPrivateRepo;
  return known(cwd) ? [] : hits;
}
