/**
 * Pure helpers for the render_completion_card ship-successful variant guard.
 *
 * `ship-successful` is the only variant that asserts "merged to remote". The
 * guard refuses to render it on self-report alone — the caller MUST prove the
 * merge by passing BOTH `state.pushed` and `state.merged`. Without that proof
 * the variant is corrected to `ready`.
 *
 * Because that correction is otherwise invisible, a genuinely-shipped run that
 * simply forgot to pass `state` (e.g. a manual render when the ship
 * skill isn't registered) would render as "📦 READY — SHIP oder ÄNDERN?" — an
 * actively misleading card right after a successful merge. So the downgrade now
 * also surfaces a self-documenting note (see renderDowngradeNote + index.js
 * renderCard) explaining why and how to fix the call.
 *
 * Extracted from index.js so it is unit-testable without booting the MCP server
 * (index.js connects a stdio transport at import time).
 */

export const DOWNGRADE_NOTE = {
  de: 'ℹ️ **Variante auf `ready` korrigiert** — `ship-successful` braucht `state.merged` + `state.pushed` als Merge-Beweis; beides ist im Aufruf nicht gesetzt. Wirklich gemerged? Dann beim Render `state:{ pushed:true, merged:"<base>" }` mitgeben.',
  en: 'ℹ️ **Variant corrected to `ready`** — `ship-successful` needs `state.merged` + `state.pushed` as merge proof; neither is set in the call. Actually merged? Pass `state:{ pushed:true, merged:"<base>" }` when rendering.',
};

/** One half of the proof is there: the note names only the other one. */
export const PARTIAL_PROOF_NOTE = {
  de: (field, value) => `ℹ️ **Variante auf \`ready\` korrigiert** — \`ship-successful\` braucht \`state.merged\` + \`state.pushed\` als Merge-Beweis; im Aufruf ist \`${field}\` nicht gesetzt. Wirklich gemerged? Dann beim Render \`${value}\` mitgeben.`,
  en: (field, value) => `ℹ️ **Variant corrected to \`ready\`** — \`ship-successful\` needs \`state.merged\` + \`state.pushed\` as merge proof; the call does not set \`${field}\`. Actually merged? Pass \`${value}\` when rendering.`,
};

/** `released` over a state that says nothing was pushed. */
export const RELEASED_NOTE = {
  de: 'ℹ️ **Variante auf `ready` korrigiert** — `released` heißt, ein Kanal wurde auf dem Remote bewegt, der Aufruf sagt aber `state.pushed: false`. Wirklich promotet? Dann beim Render `state.pushed` weglassen oder auf `true` setzen.',
  en: 'ℹ️ **Variant corrected to `ready`** — `released` means a channel moved on the remote, but the call says `state.pushed: false`. Actually promoted? Drop `state.pushed` or set it to `true` when rendering.',
};

export const FILE_ONLY_NOTE = {
  de: 'ℹ️ **Variante auf `ready-files` korrigiert** — dieses Projekt ist kein Git-Repo (`state.mode: "file-only"`), also gibt es weder Push noch PR noch Merge. Die Arbeit liegt auf der Platte; die Card behauptet bewusst nichts über ein Remote.',
  en: 'ℹ️ **Variant corrected to `ready-files`** — this project is not a git repo (`state.mode: "file-only"`), so there is no push, no PR and no merge. The work is on disk; the card deliberately claims nothing about a remote.',
};

export const RELEASED_LOCAL_NOTE = {
  de: 'ℹ️ **Variante auf `ship-successful` korrigiert** — dieses Repo hat kein Remote (`state.mode: "git-no-remote"`), also wurde kein Kanal bewegt. Gemergt ist nur lokal.',
  en: 'ℹ️ **Variant corrected to `ship-successful`** — this repo has no remote (`state.mode: "git-no-remote"`), so no channel moved. The merge is local only.',
};

export const NO_REMOTE_NOTE = {
  de: 'ℹ️ **Variante auf `ready` korrigiert** — dieses Repo hat kein Remote (`state.mode: "git-no-remote"`), der Ship endet beim lokalen Commit. Push, PR und Merge gibt es hier nicht.',
  en: 'ℹ️ **Variant corrected to `ready`** — this repo has no remote (`state.mode: "git-no-remote"`), so the ship ends at the local commit. There is no push, PR or merge here.',
};

export const FOREIGN_ROOT_NOTE = {
  de: 'ℹ️ **Variante auf `ship-blocked` korrigiert** — das Repo gehört einem übergeordneten Verzeichnis (`state.mode: "git-foreign-root"`); ship_release verweigert dort Merge und Release. Nichts wurde released.',
  en: 'ℹ️ **Variant corrected to `ship-blocked`** — the repo belongs to a parent directory (`state.mode: "git-foreign-root"`); ship_release refuses to merge or release there. Nothing was released.',
};

/**
 * Decide the effective completion-card variant. Policed are the variants that
 * claim something about the remote: `ship-successful` (needs push + merge as
 * proof) and `released` (a promote-only card carries no state, so only a state
 * that contradicts it counts: `pushed: false`, no repo, no remote, a foreign root).
 * @param {string} variant - the requested variant
 * @param {object} [state] - completion state ({ pushed, merged, ... })
 * @returns {{ variant: string, downgraded: boolean, reason: string|null }}
 */
export function correctShipVariant(variant, state) {
  if (variant === 'ship-successful' || variant === 'released') {
    const s = state || {};
    // A file-only project can never satisfy pushed+merged — there is no remote
    // to push to and no PR to merge. Downgrading it to `ready` with the standard
    // note told the user to pass `state:{pushed:true, merged:"<base>"}`, advice
    // that is impossible to follow and would be a lie if it were. Route it to
    // the file-only variant instead, which claims nothing about a remote.
    if (s.mode === 'file-only') {
      return {
        variant: 'ready-files',
        downgraded: true,
        reason: 'file-only: no remote to push to, no PR to merge',
      };
    }
    // ship_release refuses a repo rooted above the project, so no merge or
    // release happened — never claim one (#871). Plain ship-blocked.
    if (s.mode === 'git-foreign-root') {
      return {
        variant: 'ship-blocked',
        downgraded: true,
        reason: 'git-foreign-root: the repo belongs to a parent directory, ship_release refused',
      };
    }
    // A git repo without a remote merges LOCALLY (ship_release): `merged` is
    // the proof, there is nothing to push. Without it the ship ended at the
    // commit, and "pass pushed + merged" is advice nobody can follow (#500).
    if (s.mode === 'git-no-remote') {
      // Without a remote no channel moves (promote needs origin): what is left
      // of a "release" is the local merge.
      if (s.merged) {
        return variant === 'released'
          ? { variant: 'ship-successful', downgraded: true, reason: 'released-local: no remote, only the local merge happened' }
          : { variant, downgraded: false, reason: null };
      }
      return {
        variant: 'ready',
        downgraded: true,
        reason: 'git-no-remote: the ship ends at the local commit',
      };
    }
    if (variant === 'released') {
      return s.pushed === false
        ? { variant: 'ready', downgraded: true, reason: 'released: pushed=false' }
        : { variant, downgraded: false, reason: null };
    }
    if (!s.pushed || !s.merged) {
      return {
        variant: 'ready',
        downgraded: true,
        reason: `pushed=${!!s.pushed}, merged=${!!s.merged}`,
      };
    }
  }
  return { variant, downgraded: false, reason: null };
}

/**
 * Localized self-documenting note shown on the card when a downgrade fired.
 * It names only what the call really left out. The file-only downgrade gets its
 * own wording — the generic note's remedy cannot be carried out in a project
 * without a remote.
 */
export function renderDowngradeNote(lang, reason) {
  const proof = /^pushed=(true|false), merged=(true|false)$/.exec(reason || '');
  if (proof && proof[1] !== proof[2]) {
    const note = PARTIAL_PROOF_NOTE[lang] || PARTIAL_PROOF_NOTE.de;
    return proof[1] === 'false' ? note('state.pushed', 'state.pushed: true') : note('state.merged', 'state.merged: "<base>"');
  }
  const table = (reason && reason.startsWith('file-only')) ? FILE_ONLY_NOTE
    : (reason && reason.startsWith('git-no-remote')) ? NO_REMOTE_NOTE
      : (reason && reason.startsWith('git-foreign-root')) ? FOREIGN_ROOT_NOTE
        : (reason && reason.startsWith('released-local')) ? RELEASED_LOCAL_NOTE
          : (reason && reason.startsWith('released')) ? RELEASED_NOTE
            : DOWNGRADE_NOTE;
  return table[lang] || table.de;
}
