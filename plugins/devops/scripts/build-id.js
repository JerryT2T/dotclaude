#!/usr/bin/env node
/**
 * @script build-id
 * @version 0.3.0
 * @plugin devops
 * @description Compute build-ID from source code and assets only.
 *   Excludes config, docs, build artifacts, lock files, and metadata.
 *   Same source code + assets = same build-ID (deterministic, idempotent).
 *   Output: 7-char hash to stdout.
 *   A tracked file deleted in the working tree (not yet staged) drops out of
 *   the hashed list and is folded into the hash by name instead — the build
 *   id stays readable mid-refactor and still changes with the deletion (#423).
 */

const { execSync } = require('child_process');
const fs = require('fs');

// Patterns excluded from the build hash — only source code and assets matter.
const EXCLUDE = [
  // Documentation
  '*.md',
  'LICENSE',
  // Package metadata & lock files
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  '*.lock',
  // Config files
  'tsconfig*.json',
  'jest.config.*',
  'vitest.config.*',
  '*.config.*',
  '.editorconfig',
  '.gitignore',
  '.gitattributes',
  '.prettierrc*',
  '.eslintrc*',
  'eslint.config.*',
  '.env*',
  // Build outputs
  'dist/',
  'build/',
  'out/',
  '.next/',
  '.nuxt/',
  '.cache/',
  // Tooling
  '.claude/',
  '.vscode/',
  '.idea/',
  'node_modules/',
  // Build log
  'BUILDLOG.md',
];

function folderState(dir) {
  try {
    if (fs.lstatSync(dir.replace(/\/$/, '')).isSymbolicLink()) return fs.readlinkSync(dir.replace(/\/$/, ''));
    return execSync('git rev-parse HEAD', { windowsHide: true, cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}

const pathspecs = EXCLUDE.map(p => `:(exclude)${p}`);

try {
  // List source files (tracked + untracked, excluding gitignored). -z: without it git
  // quotes a name with an umlaut, and that file counted as deleted for good.
  const filesRaw = execSync(
    `git ls-files -z --cached --others --exclude-standard -- . ${pathspecs.map(p => `"${p}"`).join(' ')}`,
    { windowsHide: true, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }
  );

  if (!filesRaw) {
    process.stdout.write('0000000\n');
    process.exit(0);
  }

  const listed = filesRaw.split('\0').filter(Boolean).sort();

  // `git ls-files --cached` still lists a tracked file that was deleted in the
  // working tree but not staged; `git hash-object --stdin-paths` then fails on
  // that ONE path and every card in the session reads `Build no-build-id`
  // (#423). Hash only what exists, and fold the missing paths in by name so
  // the deletion itself still moves the build id.
  const files = [];
  const missing = [];
  // A submodule, a nested repository or a link to a folder is one entry git
  // cannot hash as a file: it counts with its name and commit / link target.
  const folders = [];
  for (const f of listed) {
    if (!fs.existsSync(f)) missing.push(f);
    else if (fs.statSync(f).isDirectory()) folders.push(`${f} ${folderState(f)}`);
    else files.push(f);
  }

  // Hash each file's content via git (reads from working tree)
  const hashes = files.length
    ? execSync('git hash-object --stdin-paths', { windowsHide: true,
        input: files.join('\n'),
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
      }).trim()
    : '';

  // Combine all hashes into a single deterministic hash
  const combined = execSync('git hash-object --stdin', { windowsHide: true,
    input: hashes + (missing.length ? `\ndeleted:${missing.join('\n')}` : '') + (folders.length ? `\nfolders:${folders.join('\n')}` : ''),
    encoding: 'utf8',
  }).trim();

  const hash = combined.substring(0, 7);
  process.stdout.write(hash + '\n');
} catch (e) {
  process.stderr.write(`✗ build-id error: ${e.message}\n`);
  process.exit(1);
}
