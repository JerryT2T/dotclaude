/**
 * @module ship/lib/tag-handoff
 * @description When the session cannot push the ring tag, the owner can (#566).
 *
 *   A tag push that the remote refuses for permission reasons (a token without
 *   tag rights, a protected tag rule, a cloud session with a read-only remote)
 *   fails the same way on every retry — retrying only burns the wait. And a
 *   missing `alpha/vX.Y.Z` is not cosmetic: promotion and tag-triggered
 *   workflows read it. So the failure path classifies the error and hands the
 *   owner the exact commands that create the tag the pipeline would have
 *   created — annotated, on the merge commit, verified on the remote.
 */

/** Git / GitHub messages that no retry changes. */
const PERMANENT_PATTERNS = [
  /\b403\b/,
  /permission (?:to \S+ )?denied/i,
  /\bGH0(?:06|13)\b/, // protected branch / repository rule violations
  /protected (?:tag|ref|branch)/i,
  /refusing to allow/i,
  /not allowed to (?:push|create|update)/i,
  /pre-receive hook declined/i,
  /write access to repository not granted/i,
  /authentication failed/i,
  /only (?:branch(?:es)?|branch pushes) (?:can|may|are)/i,
  /(?:tags?|refs\/tags\/\S*) (?:is|are) not (?:allowed|supported|permitted)/i,
  /write access to this github api path is not permitted/i, // the cloud session's GitHub proxy (#1202)
];

// The claude.ai cloud GitHub proxy takes branch pushes only: a tag push (and a
// branch deletion) is rejected there, the same way on every attempt. These are
// worded loosely ("proxy ... refused"), so a transient network error that names
// the proxy (`proxyconnect tcp: ... connection refused`) must not match them.
const PROXY_PATTERNS = [
  /proxy.*(?:reject|refus|den(?:y|ied)|not allowed|blocked)/i,
  /(?:reject|refus|den(?:y|ied)|block)\w*.*\b(?:tag|tags)\b.*\bproxy\b/i,
];
const TRANSIENT_NETWORK = /proxyconnect|connection (?:refused|reset|timed out)|could not resolve/i;

/** A claude.ai cloud session: its GitHub proxy refuses every tag write (environment policy, #1202). */
export function isCloudSession(env = process.env) {
  return env.CLAUDE_CODE_REMOTE === "true";
}

/** True when the push error is one a retry cannot fix. */
export function isPermanentPushError(err, env = process.env) {
  const text = String((err && (err.stderr || err.message)) || err || "");
  if (PERMANENT_PATTERNS.some((re) => re.test(text))) return true;
  if (!TRANSIENT_NETWORK.test(text) && PROXY_PATTERNS.some((re) => re.test(text))) return true;
  // In a cloud session a tag push ends with "unexpected disconnect": the proxy, not the network.
  return isCloudSession(env) && /unexpected disconnect|the remote end hung up/i.test(text);
}

/** Offered while the repo lacks the CI workflows; the workflow's first run also sets the tag that is missing now. */
const SETUP_OFFER = {
  text: "Tag-Workflow einrichten — einmalig; GitHub setzt dann den fehlenden Tag und alle künftigen (kein Owner-Schritt mehr)",
  reply: "Tag-Workflow einrichten", template: "templates/tag-on-version.yml", target: ".github/workflows/tag-on-version.yml",
};

/** The same reply for beta and stable. Its merge starts nothing: promote-tag.yml runs only when a promotion starts it. */
const PROMOTE_SETUP_OFFER = {
  text: "Promote-Workflow einrichten — einmalig: PR mergen, dann die Promotion wiederholen (der Merge allein setzt keinen Tag)",
  reply: "Tag-Workflow einrichten", template: "templates/promote-tag.yml", target: ".github/workflows/promote-tag.yml",
};

/**
 * The hand-off of a cloud promotion that CI could not finish: the commands for
 * the tags still missing, in the order ship_promote creates them.
 *
 * @param {{ steps: {tag: string, payload: object}[], sha: string, workflowMissing?: boolean, why?: string, error?: string }} p
 *   why: the reason when the workflow was not started at all
 */
export function promoteHandoff({ steps, sha, workflowMissing, why, error }) {
  return {
    tags: steps.map((s) => s.tag),
    target: sha,
    runWhere: "in a local clone of the repository (Desktop app or terminal)",
    reason: why || (workflowMissing
      ? "Cloud sessions cannot push tags, and this repository has no .github/workflows/promote-tag.yml on its default branch that could do it."
      : ".github/workflows/promote-tag.yml did not create the tags in time — check its run on the Actions tab, then promote again."),
    ...(error && { error: String(error).slice(0, 200) }),
    ...(workflowMissing && { setupOffer: PROMOTE_SETUP_OFFER }),
    commands: [
      "git fetch origin --tags",
      ...steps.flatMap(({ tag, payload }) => [
        `git tag -a ${tag} ${sha} -m '${JSON.stringify(payload)}'`,
        `git push origin refs/tags/${tag}`,
      ]),
    ],
  };
}

/**
 * The copy-ready block that creates `channelTag` by hand. `sha` is the merge
 * commit; without it the owner resolves it from `origin/<base>` after the
 * fetch, which is the commit the pipeline would have tagged.
 *
 * @param {{ channelTag: string, channel: string, version: string, sha?: string|null, base: string, permanent: boolean, error?: string }} p
 */
export function tagHandoff({ channelTag, channel, version, sha, base, permanent, error, cloud, workflowMissing, workflowWaited }, env = process.env) {
  const inCloud = cloud === undefined ? isCloudSession(env) : !!cloud;
  const target = sha || `origin/${base}`;
  const message = JSON.stringify({ channel, version });
  const quoted = `'${message.replace(/'/g, "'\\''")}'`;
  return {
    tag: channelTag,
    target,
    // A cloud session never pushes a tag (the GitHub proxy takes branches only): the
    // owner runs the commands in a clone on their own computer.
    ...(inCloud && { runWhere: "in a local clone of the repository (Desktop app or terminal) — a cloud session cannot push tags" }),
    permanent: !!permanent,
    reason: permanent && inCloud
      ? "Cloud sessions cannot push tags: the session's GitHub proxy refuses every tag write (environment policy). Set it once on your PC."
      : permanent
        ? "The remote refused the tag push for this session (permission) — no retry changes that."
        : "The tag push kept failing after its retries.",
    error: error ? String(error).slice(0, 200) : undefined,
    // #1212: the cloud cannot push the tag, but the repo's own CI can. Without
    // templates/tag-on-version.yml the card offers to set it up so the next ship
    // needs no owner step; with it, the tag simply never showed up in time.
    ...(inCloud && workflowMissing && { setupOffer: SETUP_OFFER }),
    ...(workflowWaited && { workflowNote: ".github/workflows/tag-on-version.yml exists but the tag did not appear within the poll budget — check the workflow run (Actions tab) before tagging by hand." }),
    commands: [
      `git fetch origin ${base}`,
      `git tag -a ${channelTag} ${target} -m ${quoted}`,
      `git push origin ${channelTag}`,
      `git ls-remote --tags origin ${channelTag}`,
    ],
    gates: `${channelTag} is what promotion (ship_promote) and tag-triggered workflows read — until it exists, v${version} is on ${base} but on no channel.`,
    note: "Done only when ls-remote lists the tag — \"Everything up-to-date\" proves nothing. Do not use GitHub's web release form: it creates a lightweight tag, the ring model needs an annotated one.",
  };
}
