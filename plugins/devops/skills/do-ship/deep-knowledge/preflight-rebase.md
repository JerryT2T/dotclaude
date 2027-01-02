# Ship — Pre-flight and rebase details

Referenced by `/do-ship` Step 1a and Step 1b. Moved verbatim from SKILL.md;
the gate decisions (BLOCK, lockout, STOP) stay in the skill.

## Dirty tree from untracked files

The Desktop app refuses to archive a session whose worktree is dirty, and it
copies the main checkout's untracked `.claude/` into every new worktree. An
untracked file moved aside so preflight passes and put back after the merge
blocks the archive — observed with `.claude/settings.json` (2026-09-23). Settle
each file where it belongs, inside this ship:
- **Plugin configuration** (`.claude/settings.json`, the rest
  of the *MUST be tracked* list in `{PLUGIN_ROOT}/deep-knowledge/project-setup.md`
  § .gitignore) → commit it. Include it in the ship when it matches the main
  checkout's copy.
- **Plugin runtime state** → it belongs in `hooks/lib/runtime-ignores.js`, which
  renders into the managed `# >>> claude (managed) >>>` block of `.gitignore`
  (`scripts/claude-ignore.js migrate`; a file missing there is a plugin bug —
  add it to that list), or delete it when
  it is a stray hook artifact (e.g. a `.claude/` created in a subdirectory).

## Uncommitted tracked work

`ship_run` returns `needs: "uncommitted-work"` when tracked modifications are
the only thing between the branch and a ship (#940) — typically "ship it" right
after a working session, with nothing committed yet. Those edits ARE the ship:
1. Read `detail.files`. A file this session did not touch and that does not
   belong to the branch's work (a stray local tweak) → leave it out and say so;
   it stays dirty, so the re-call reports `preflight-failed` and the ship
   BLOCKs on it.
2. Stage the rest by name (never `git add -A`) and commit once with a
   conventional message taken from the planned PR title.
3. Call `ship_run` again with the same params — preflight now sees the commit
   ahead of base and pushes it.

Untracked files never land here; they keep § Dirty tree from untracked files.

A `cloud-rules` check (`checks[].name == "cloud-rules"`, `scripts/cloud-rules.js`)
with a warning means the repo's managed working-rules file `.claude/rules/devops.md`
is missing or out of date. Preflight only reports it (#1321): it never writes,
stages or commits the file on the shipping branch, so a feature PR carries only
its own change. Name it as an open point; the file lands on its own (its own
commit or PR via `scripts/cloud-rules.js write`). Switch: devops-config
`cloud.rulesFile`.

## Merge loop

Step 1b, only when `needsRebase: true` (the flag keeps its name; the ship
integrates by **merge**, not rebase — one conflict round on the final tree, and
`isRebasedOnto` stays true afterwards). `ship_run` normally does this itself and
returns `needs: "conflict"` / `"merge-decisions"` only when you must act.

1. **Set diff3** (if `config-conflictstyle` warning): `git config merge.conflictstyle diff3`

2. **Snapshot the own tip, then merge base in**:
   ```bash
   git fetch origin <base>
   git update-ref refs/devops/intent/<branch> HEAD
   git merge origin/<base> --no-edit
   ```
   The snapshot is what the survival check compares the upstream changes
   against (what *this* side intended).

3. **Clean merge**: run the survival check (see `merge-decisions.md`) — a
   textual merge can still drop an upstream hunk silently, so upstream changes
   that did not survive are listed even without a conflict. Then push and
   re-check (go to 1c).

4. **Conflicts** — sort every hunk by class (table below), then follow
   § Merge conflict resolution for the automatic ones. Never take a side
   wholesale: no `--ours` / `--theirs`, no `-X`, no `-s ours`, no
   `git checkout --ours|--theirs`, no whole-file Write over a conflicted file.

   One exception, and `ship_run` applies it itself: **files the ship rewrites**
   (`hooks/lib/generated-files.js` — `.claude/project-map.md`,
   `plugins/devops/hooks/hooks.json`, and every file a project marks
   `devops-generated` in `.gitattributes`). They take the base's side
   (`git checkout --theirs -- <file>`), because the next build or bump writes
   this ship's part again; `.claude/merge-decisions.json` becomes the union of
   both sides. A `needs: "conflict"` that names such files as
   `detail.generatedFiles` next to real code conflicts: resolve those the same
   way by hand, the code files by class. A project adds its own with one line
   per file, e.g. `public/release-notes.json devops-generated` — only for a
   file a build or bump step rewrites in full, never for a hand-edited one.

   `needs: "conflict"` with `detail.reason: "ignored-overwrite"` is no text
   conflict: the base brings `detail.files`, which exist here as files git
   ignores (`.env.local`). `git merge` would overwrite them silently, so move
   or rename them first, never delete them, then call `ship_run` again.

   | Class | What happened | Who resolves |
   |---|---|---|
   | complementary / redundant / superseding | different elements or properties, or the same change | you, keep both intents |
   | technical exclusive | different implementation, no user-facing difference | you pick the better one |
   | `unseen-lost` / `moved` | upstream change the branch never saw, or inside a container the branch restructured | you restore it into the new structure |
   | `same-aspect` | same element AND same property / logic branch (colour, shape, position, branch) changed on both sides | **the user** |
   | `rule-vs-exception` | own cross-cutting rule covers an element the other side set explicitly | **the user** |
   | delete vs. modify, unclear intent | | **the user** |

   User decisions go through `merge-decisions.md` (visual → concept page, text
   question only for logic/structure; lockout: BLOCK). When a resolution
   cannot be settled from code context, `git merge --abort` and treat the
   hunk as a user decision — never guess a winner.

5. **Push**: plain `git push` (a merge does not rewrite history; use
   `--force-with-lease` only if the remote branch was rewritten earlier).

6. **No suite run here.** Do not run the full test suite after the merge:
   `ship_build` (Step 2) runs it on exactly the merged tree and is the gate, and
   the pre-flight sentinel makes the `pre.test.fullguard` hook refuse a hand-run
   full suite during a ship anyway. A second run on the same tree costs ~3 min
   and proves nothing new. A filtered run (`npx vitest run <files>`) of the files
   a conflict touched is fine for diagnosing a resolution. If `ship_build` goes
   red, diagnose and fix then.

## Merge conflict resolution

   a. `git diff --name-only --diff-filter=U` to list conflicting files.
   b. For each conflicting file:
      - Read the file (contains `<<<<<<<`/`|||||||`/`=======`/`>>>>>>>` markers with diff3 base section)
      - Analyze **both sides semantically**: what did our branch change vs. what did base change?
      - Check **chronological context**: which change is newer? Do they contradict or complement each other?
      - Classify the hunk (table above). Only the automatic classes are resolved
        here; produce a merged version that preserves **both** intents
      - Write the resolved file, then `git add <file>` — with **all four** marker
        lines removed, `|||||||` included. Deleting the familiar three and
        leaving the diff3 base marker is the failure `no-conflict-markers` exists
        for; it blocks the ship at Step 4 rather than landing on main.
   c. `git commit --no-edit` once every file is staged.
   d. A rebase still in progress (older branch state): `git rebase --continue`
      and repeat (b)–(c) per commit, with "ours"/"theirs" polarity swapped
      (`merge-safety.md` § Scope).

## Base auto-detection

The tool **auto-detects** the correct base branch:
- If on a sub-branch like `feat/42-video-filters-core`, it detects `feat/42-video-filters` as the parent and uses it as base.
- Otherwise it uses the repository's default branch (resolves `origin/HEAD` — typically `main`, but `master` or any other name works too). A clone without `origin/HEAD` asks the remote once and stores the answer; when the remote does not answer, the ship stops with "Default branch unknown" instead of assuming `main` (#1485). Only a repo without a remote falls back to its local `main` / `master`.
- You can override by passing an explicit base: `ship_preflight({ base: "feat/42", cwd: "<cwd>" })`.

## Carried-forward fields

If Step 0 captured an `outOfBandDeploy:` glob list from the extension, pass it:
`ship_preflight({ cwd: "<cwd>", outOfBandGlobs: ["**/migrations/**", ...] })`.
Otherwise omit it — the tool uses stack-agnostic defaults.

The result carries `outOfBandDeploys: { detected, files, kinds, globs }` — artifacts
this diff touches that a code merge will NOT deploy (#243). **Carry this value
forward to Step 4d.** It is informational, never a hard gate (`ready` is unaffected).
Its `components` (sub-app manifests whose version the diff changed, #695) feed
Step 6's `delivery.ship.components` — carry them forward.

## Marker check scopes

The marker check has two scopes. A marker in the files **this ship would land** is a hard error — `ship_release` re-scans immediately before committing, so one left behind by the merge in 1b is caught there too. A marker anywhere else in the repo is a **warning**: it predates this branch, so report it and open a separate fix rather than holding an unrelated release hostage.
