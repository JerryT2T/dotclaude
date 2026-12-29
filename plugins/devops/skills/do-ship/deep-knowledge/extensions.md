# Ship — Extension loading (Step 0)

Referenced by `/do-ship` Step 0. The override loader
(`hooks/lib/skill-overrides.js`, hooks `post.skill.overrides` /
`prompt.skill.overrides`) reads the global and project `reference.md` and
injects them as one `[skill-overrides]` block; the Codex context step stays in
SKILL.md.

## Legacy extension names

The loader falls back to the pre-PR-2 `~/.claude/skills/ship/` / `{project}/.claude/skills/ship/` where `do-ship/` does not exist — an extension written before the rename keeps working.

The pre-PR-2 `~/.claude/skills/promote/` / `{project}/.claude/skills/promote/` is injected in addition, labelled "promote mode only" — it applies to a promotion (Step 5d / promotion-only) and nothing else.

## Captured fields

Capture, if present in the merged `reference.md`, for use later in this run:
- `outOfBandDeploy:` — a list of path globs for artifacts a code merge does NOT
  deploy (DB migrations, edge/serverless functions). Pass them to `ship_preflight`
  in Step 1a. Omit when absent — the tool applies stack-agnostic defaults.
- `deploy:` — a deploy handler (e.g. `supabase`) that can actually APPLY those
  artifacts post-merge. Used by Step 4d. When absent, Step 4d raises the deploy
  gate instead of deploying.
- `versionFiles:` — extra files that carry the version (#941), each as
  `{ path, key }` (JSON, dotted key, e.g. `expo.version`) or `{ path, pattern }`
  (a regex whose first capture group is the version, e.g.
  `APP_VERSION = '([^']+)'`). Pass the list to `ship_run` as `versionFiles`: the
  bump writes them and `version-consistent` checks them. A prose "Version files"
  list without that shape → turn each entry into one of the two forms; a file
  you cannot express that way is named in the card's `open`, never dropped.
  Never needed for `package-lock.json` / `npm-shrinkwrap.json`: the bump writes them with `package.json`.
  **Fallback (#1017):** when the repo has no plugin.json / package.json /
  marketplace.json, the first `versionFiles` entry is the version source (read for
  the bump base and the default ring tag `alpha/v<version>`). With none declared,
  a Home Assistant `custom_components/*/manifest.json` (`"version"`) is detected
  and bumped automatically. If neither exists and `bump` is not `none`,
  `ship_run` stops with `needs: "version-file-missing"` instead of merging
  unbumped and untagged — declare `versionFiles:` or ship with bump `none`.
- `deployParity:` — overrides for the deploy-parity build (Step 2.5):
  `disable`, `buildCmd`, `installCmd`, `dir`, `timeoutSec`, `passEnv`.
