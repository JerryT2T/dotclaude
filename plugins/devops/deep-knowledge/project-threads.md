# Claude Projects Threads

How the devops plugin behaves in a thread of a Claude Project (claude.ai/code, Desktop Code tab → Projects): prompt intake, rights, work folder, title, questions, the completion card, concept pages and ship. Feature `project-threads` (alpha) gates what the person sees; the safety lines below apply on every channel. Wording: the new thing is always "Claude Project" / "Claude-Projekt" (`CONVENTIONS.md` § Glossary).

Code: `hooks/lib/project-thread.js` (detection, PROMPT INTAKE CONTRACT, the thread's title), `hooks/dispatch/dispatch.js` (`normalizeInput`), `hooks/lib/title-plan.js` (`threadTitlePlan`), `hooks/lib/thread-rights.js`, `hooks/lib/branch-fix.js` (`threadFix`), `mcp-server/lib/mode-state.js` (`threadTitleInstruction`, `coordinatorStatusInstruction`), `mcp-server/index.js` (`THREAD_RELAY_INSTRUCTION`). Title scheme: `session-title-scheme.md`.

## Where the plugin runs

A project has one coordinator (the project chat) and threads that do the work. Official doc: https://code.claude.com/docs/en/claude-projects.

| Place | Runs where | devops loaded? |
|---|---|---|
| Thread on this computer ("Work locally") | a Claude Code session here, started over Remote Control, in ONE folder the person picked (may be a non-repo parent folder; several threads may share it) | yes: hooks, MCP server, skills and settings of this machine (measured 2026-11-21) |
| Cloud thread | a cloud container, own clone and branch | only when the plugin is enabled for the claude.ai account (claude.ai > Plugins; a project has no Plugins tab). Per the official doc a cloud thread loads the repo's `CLAUDE.md`, `.claude/CLAUDE.md`, root `.claude/rules/`, skills, agents and commands (with exceptions), but runs no repo hooks and loads no `.mcp.json` servers. The hooks and the MCP server of the account's devops copy do run (measured 2026-12-26), § Cloud container |
| Coordinator (project chat) | a cloud session | its hook texts arrive when the plugin is enabled for the claude.ai account (reported by a coordinator 2026-12-29, not measured; earlier it loaded none, so nothing essential relies on it). Otherwise it gets the project instructions (Project settings > Memory, 16,000 characters) and nothing from this machine |

What a cloud thread needs without the plugin comes from the repo: `.claude/rules/devops.md` (`scripts/cloud-rules.js`; a new repo gets it with project setup; in an established one `ship_preflight` reports it missing and it lands in its own commit) and the rules do-learn stores under `.claude/rules/` (`skills/do-learn/deep-knowledge/routing-details.md`).

## Cloud container

`hooks/lib/environment.js` `isCloud()` (`CLAUDE_CODE_REMOTE=true`) is the one switch. Everything below exists only there; on the computer nothing of it runs (`hooks/cloud/compare-local.js` compares every reply with another checkout, `hooks/cloud/cloud.test.js` tests both sides).

| Topic | What holds | Code |
|---|---|---|
| Repository | the session starts in the folder above the clone: hooks and MCP tools go to the clone; several clones → the touched file decides, nothing is guessed | `environment.js`, `dispatch.js` |
| Settings | the home folder is empty: channel, delegation, language, thread location, thread effort come from `.claude/devops-cloud.json` in the repo, written on the computer with `scripts/cloud-profile.js write`; in a container the settings scripts write what the file supports (language, delegation, thread location, thread effort) and refuse the rest | `hooks/lib/cloud-profile.js` |
| Rules of the place | one `[cloud]` block at every session start (questions, waiting, pushing, GitHub, UI, computer) | `ss.cloud.rules` |
| Wake-up | the container is replaced after about 10 to 15 idle minutes and takes every cron with it. `send_later` survives, but is refused in a thread linked to the computer: then nothing wakes it and no reply promises that. A far timer of a devops skill is refused, `wakeId=` makes a wake count once | `hooks/lib/cloud-wake.js` |
| GitHub | GraphQL answers 403. Plugin code goes through `scripts/lib/gh.js`, skills through `scripts/gh-rest.js` (arguments and JSON of gh). An error is unknown, never "nothing found" | `scripts/gh-rest.js` |
| Pull request | its state is read again at a prompt (at most every 5 minutes) and said when it changed | `prompt.cloud.state` |
| MCP server | links the packages in `mcp-server/vendor/modules`, no `npm install`. After a change of `mcp-server/package.json` run `scripts/build-mcp-vendor.mjs` | `mcp-server/lib/ensure-deps.js` |
| UI | `scripts/ui-check.js`: headless Chromium, reported as such | |
| Usage | `get_usage`, the card and the `[budget]` line read the week through one minimal CLI call, reused for 5 minutes. Session start and prompts never wait for it. A failed reading is unknown, never 0 % | `scripts/cloud-usage.js`, `usage.md` § Cloud container |
| Long runs | `scripts/task-queue.js`: a list with a fixed end, refilled round by round until the end time or the weekly target, kept in the project's shared folder; one `send_later` at a time wakes it | `modes/burn.md` § Cloud |
| Hand-over | `scripts/handoff.js write` / `check`, both directions. The computer pushes only with `--push`, into a public repository only after `consent on` | |
| Diagnosis | "devops status" → version, channel, repository, wake-up, GitHub in five lines | `scripts/cloud-status.js` |

## Local threads first

Where a thread runs is the coordinator's choice, so nothing on this machine can force it. The plugin works the three places it does reach, none of them with a device name or path:

- **Coordinator:** the `local-first` block of the project instructions text (`project-instructions-snippet.md`, § Where threads run below) says "work locally first": start each thread with "Work locally" on an online device whose connected folder holds the project's repository, looked up each time; the cloud only when the person asks for it, picks it, or no such device is online. It replaces a per-project instruction that names a fixed PC and folder.
- **Cloud thread:** the managed `.claude/rules/devops.md` (§ Where a thread runs) loads with or without the plugin; with `CLAUDE_CODE_REMOTE=true` and a wake prompt the thread says in its first reply that it runs in the cloud, then does the work. It asks the coordinator for local threads only when the project instructions carry no "Where threads run" block: with one, the cloud was chosen.
- **Local thread:** the first-wake setup hint names the "Where threads run" block, and a once-per-project check asks the thread to look for the current block in its instructions.

Not covered: a cloud thread cannot tell whether a device with the repo is online, and it does not move itself; the coordinator decides the next thread. A lagging cloud copy of the plugin is caught on this machine (`hooks/lib/cloud-update.js`), not in the cloud.

## Where threads run

The person wants local first: a thread on the computer (through Remote Control, also when the request comes from the phone), the cloud only when the computer cannot be reached. Official per-project setting: Project settings > Environment > "Your computer" (Off / On / On with worktrees), with the folders Claude may use without asking, one of them the default. It makes local threads possible. It does not say where a start goes.

The setting `threadLocation` (devops-config, machine-wide: `threadLocation.default`, plus `threadLocation.projects` with entries `chan_<id>=<value>`) says what the project's instructions ask of the coordinator. Code: `hooks/lib/thread-location.js`, `scripts/thread-location.js` (`list`, `set <value> [--project <id>]`, `block [--project <id>]`, `name <id> <name>`), the Home row devops Home > Einstellungen > „Thread-Ort“ (dropdown, per-project exceptions, copy button). The wake envelope carries only the project id, so the Home row shows a name from `~/.claude/devops-thread-seen.json` (`projectNames`): the project's own name, read from the transcript of a local thread when the row lists the projects; until then the folder of its first local thread in a git repository (a parent folder that holds several projects names nothing); a name given with `name` wins over both. Without any it shows the shortened id. Listed are only Claude Projects: ids a local thread was seen for, ids with an exception, and ids named with `name` (the way to add a project that so far ran in the cloud only). A made-up id of a test or eval run (`chan_x`) is neither recorded nor listed. A folder project starts no threads, so it has no line here: its settings are in devops Home > Einstellungen > „devops-Einstellungen“, whose picker offers every git repository under `wipWatch.roots` (`scripts/project-folders.js`).

| Value | What the block asks |
|---|---|
| `local-first` (default) | every thread with "Work locally" on an online device whose connected folder holds the project's repo, looked up each time, never from a saved path. The cloud is offered (question 1) only for backlog work, limit-burning runs, work while the person is away, pure research and tasks that are no development, only when the task does not need the computer, at most 3 of 10 starts, and the answer is remembered per kind of task. No device online: wait or cloud (question 2). Another start failure is reported, no switch; lost contact: report and wait; "in the cloud" for a task is a temporary exception that changes no setting |
| `local-only` | like `local-first`, but never a cloud thread by itself: unreachable computer means tell and wait |
| `cloud-first` | threads start in the cloud without a question; a task that needs the computer (app windows, sign-ins, local files or devices) starts there at once, with the reason in one line; the computer is offline: wait, or prepare in the cloud and finish locally |
| `ask` | one question before every start (computer or cloud); a cloud thread says so in its first line |

**A question never blocks.** The coordinator sets itself a reminder: unanswered for 3 minutes, the thread starts by the project's setting, as if nobody had asked (`ask`: on the computer, in the cloud only when it is offline). Where it cannot set a reminder it does not ask at all. No answer is not remembered.

**Hand-over to the computer.** A cloud thread whose rest needs the computer passes `continueLocal: { reason }` to `render_completion_card`: the card names the reason and offers „Lokal weitermachen“ (also in the mod band and the decision card, which draw the same buttons). The click pushes the work and gives the coordinator branch, rest and reason. While the computer is offline the hand-over waits and starts once it is online. Without the plugin the managed rules text asks for the same in words.

The four blocks are fenced blocks in `project-instructions-snippet.md`, each starting with the marker line `Where threads run (devops <value>, v<N>)` (`BLOCK_VERSION` in `thread-location.js`). `block` prints the one for the value in effect. The person pastes it into Project settings > Memory > Project instructions, or asks Claude to add it.

Two notes follow from it. A cloud thread says in its first reply that it runs in the cloud and asks the coordinator for local threads (§ Local threads first above). A local thread checks once per project and block version that its instructions carry the current marker line (table above): a working rule for the thread's model, not a check by code.

Limits, not to be claimed away:

- The order is a request to the coordinator. No setting enforces it, and whether the coordinator follows the wording is untested: the 3-minute reminder, the 3-of-10 ceiling and the start once a device is online included.
- Whether the coordinator knows before a start that the computer is on is not documented.
- A local thread runs only while the computer is awake with Remote Control on, needs Claude Code v2.1.280 or newer, and is unavailable while "Require trusted devices" is on. A local thread does not load the project's memory files.
- The plugin cannot read the project instructions, so the outdated-block hint is only as good as the model's look into its own context.

## Effort of a new thread

The coordinator starts threads with `start_thread`; its `effort` field is meant only for an effort the person asked for, so every thread started at the model's default. The setting `threadEffort.mode` (default `by-task`) closes that gap: `prompt.cloud.state` says the distribution (`hooks/lib/thread-effort.js`, the one source) at the first prompt of a cloud project session and again after a compaction. Not at the session start: that reply is at its size limit.

It works in every project without a file in the repo. The line says what it is: a default of the plugin, or, when the repo's `.claude/devops-cloud.json` carries `threadEffort: by-task`, a setting made there. It never claims a message of the person. `off` in that file (on any clone in reach) silences it. Needs devops enabled for the claude.ai account and synced to a version that has this.

Not enforced and not observed live yet: whether the coordinator follows a plugin default, given that its tool asks for the person's wish.

## What differs in a thread

Read off a real thread transcript:

- The person sees only what the `mcp__hearthbot__*` tools post (`post_message`, `post_widget`, `update_progress_checklist`). Plain text, `mcp__visualize__show_widget` and the session's sidebar title reach no one.
- The title the person sees is the thread's, set with `mcp__hearthbot__rename_thread {title}`.
- Every prompt is a `<wake …><project id="chan_…" type="project">` envelope around the person's message. A note from the coordinator arrives as `<relay from="coordinator" …>`.
- Every turn ends with a hearthbot call. A Stop hook that blocked did not continue the turn (one observed sample): its reason would only show up as a stale reminder on the next wake.
- **A web hand-off in a reply is held back before it posts (#1288).** `pre.thread.guide` runs the `stop.guide.handoff` detector (`hooks/lib/guide-handoff.js`, incl. a 👉 line that names a known service with one `→` or a check verb) on the `text` of `post_message` / `post_widget` / `edit_message` and denies the post once per service: start `auto-guide` instead, or, when Claude in Chrome is not connected, one line with that blocker and its fix. `stop.guide.handoff` reads the same reply texts as a fallback and shares the once-per-service state.
- **A relayed result is posted as its completion card (#1294).** When the turn's prompt relays another session's finished result (it opens with a tag, e.g. a cross-session message from a Remote Control session, and carries a `✨✨✨ … ✨✨✨` card heading), `pre.thread.card` holds back a `post_message` / `post_widget` without the card marker once per prompt: render the card (`render_completion_card` → `post_widget`) or post the relayed card verbatim. The other session's card never reaches the person; only this thread's posts do. A re-post passes (an acknowledgement that is not the result). Thread feature `on` only.
- **The checklist is the only status the person has, so it is true when a turn ends.** A line stays in progress (`✱`) only while something is really running (a background command, an agent). Work that stopped is said as what it is: which gate (`needs` of `ship_run`, a refused call, a failed step), what was not done, and, when only the person can lift it, one reply that opens with the ask and a `👉` title. `no_reply_needed` never rides in the same tool batch as the call whose result decides the status: a start that is refused or comes back with a gate would end the turn silently. Read the result first, then end the turn. Observed 2026-11-28: a ship stopped at the merge-decisions gate, the re-call in the same batch as `no_reply_needed` was refused, and the list said "ship running" until the person asked.

Detection: a wake prompt (also with uploads in front, `@"…png" <wake …>`), a whole coordinator note with the runtime's ids (`<relay from="coordinator" session="session_…">`, `<project_claude_message … thread_id="cmsg_…">`: a spawned local thread opens with the bare note) or any `mcp__hearthbot__*` tool call marks the session (`dotclaude-devops-project-thread-<session>` in the tmp dir); the Stop hook and the card renderer read that marker, else the transcript's own `projectsUserTurn` entry. The first thread of a machine also leaves `~/.claude/devops-thread-seen.json` (`hooks/lib/thread-seen.js`), which makes a lagging cloud copy of the plugin urgent (`hooks/lib/cloud-update.js`).

## Every channel (no feature gate)

- **Prompt intake.** The UserPromptSubmit dispatcher unwraps the envelope once: every prompt hook gets `prompt` (the words to act on), `prompt_raw` (the envelope) and `prompt_origin` (`person` | `coordinator` | `thread` | `machine` | `typed`). "ship it" in a thread is a ship order like a typed one. A typed prompt passes byte-identical.
- **A coordinator note is a colleague turn.** Its work is done and its issue is tracked; batch mode does not collect it, frustration detection does not read it, and it satisfies no user-word gate.
- **Rights of a colleague** (origin `coordinator` or `thread`): work and an alpha ship. A promote to beta or stable, an archive, a force-push and a destructive delete need the person's own message in the thread or a typed prompt. Enforced, not advised: `pre.thread.rights` denies the `ship_promote` tool, a channel-tag push (also `--tags`, `--follow-tags`, `--mirror` and a glob refspec under `refs/tags/`), `gh release create`, a start of the promote workflow (`gh workflow run`, `gh api` / curl to `…/dispatches`, the GitHub MCP tool; also any start by number, with an unreadable name or with `to=beta|stable`), force pushes and destructive deletes (`hooks/lib/thread-rights.js`), `pre.session.archive` denies the archive (in a thread for everyone, § Resolved, not archived); `ship-intent.js` `limitToAlpha` only words the ship order. One decision for all of them, `project-thread.js` `turnRights`: a machine turn (task notification) inherits the origin of the prompt it continues, a subagent that of its parent turn, and a prompt that cannot be read counts as a colleague in a marked thread (fail closed). The guard is registered `onFailure: block` (a crash or timeout holds the call back) and its command filter is case-insensitive, as PowerShell is. The command scan is syntactic (`hooks/lib/shell-scan.js`, one reading for every guard): comments, quoted text and here-doc bodies such as a commit message are text, while `$( … )`, backticks, `bash -c '…'` and a here-doc fed to a shell are commands. A configured git alias, `eval` or a `$VAR` command name is not seen.
- **The person's attached word is the person's.** A relay that carries the person's own message as `<cited author="user">` (the claude.ai server copies it there; its own thread prompt says a cited entry can approve a step that cannot be undone) gets person rights in `turnRights` (`citedPersonWords`): the person answers once, in the project chat, and is never asked to repeat it in the thread. A `<cited>` tag inside the coordinator's `<note>` is the coordinator's text and does not count. The relay stays origin `coordinator` for every user-word gate (batch, frustration, card affirmation). A retold answer ("Jerry said yes") stays a colleague's word: the thread then asks the coordinator to attach the person's message by its id instead of asking the person to type it again. The coordinator learns to attach from `project-instructions-snippet.md`.
- **An approval for a step on the device is asked once, naming the step (#1367).** A step that needs the person's own approval (publish a new repository, loosen a rule in the project's CLAUDE.md, a promote) and runs in a Remote Control session on the device is asked on ONE decision card (or, without a card tool, one numbered question) whose option labels name the exact action and target, e.g. "Create and publish <owner>/<repo>" / "Do not publish". A bare "ja" / "weiter" / "freigegeben" relayed without the action is what the device's permission check refuses, so the relay always carries the person's message attached by its id plus the chosen option's full label. The device session acts on that choice without a second ask. Never ask the person to type a fixed sentence; that is the last fallback when neither a card nor an attached message reaches the device. AskUserQuestion is no route here: it is blocked in a project thread's Remote Control session.
- **"devops learn" from the project chat runs do-learn in a thread.** The coordinator has no repo and loads no skill, so a learning it only writes to project memory never reaches the plugin or a repo's instructions. The snippet asks it to start a thread in the repo the learning is about, with the person's message attached, that runs `/do-learn`; such a relay is a do-learn order like a typed one.
- **Main guard on the target repo.** `pre.main.guard` checks the repo each git write acts on (`git -C`, `cd … &&`, `pushd`/`popd`, `Set-Location`, `GIT_DIR` / `GIT_WORK_TREE`, `--git-dir` / `--work-tree`), so a session started in a non-repo folder cannot commit on `main` of a repo below it. A directory that does not exist falls back to the session's folder. A pure fast-forward of `main` to its remote (`merge --ff-only <remote>/main`, where `<remote>` must be a configured remote of that repo, or `refs/remotes/<remote>/main`; `pull --ff-only`) passes, a git write behind a shell keyword (`then`, `do`, `else`, `!`, `time`) or inside a backtick or `$( … )` substitution is judged like any other, a write no segment accounts for is also checked against the session's folder, and a ship sentinel covers the other worktrees of the same repository. From any branch it also blocks a push whose destination is `main`, `master` or the remote's default branch, and a write after `git switch main` / `git checkout main` in the same command.
- **A session is a thread only by a whole envelope.** The sticky marker is set when the whole prompt is one `<wake>…</wake>` envelope or a `mcp__hearthbot__*` tool is called; an envelope pasted into a typed prompt marks nothing.
- **No state in a non-repo start folder.** Runtime state of a session whose folder is no work tree goes to `~/.claude/devops-state/` (`project-root.js` `stateClaudeDir`); the SHIP and desktop-test nudges stay silent for an edit in no git repo.
- **A `/send-to-project` turn owes no completion card** (`post.flow.completion`, `card-guard.js` `sendToProjectOnlyTurn`).
- `prompt.flow.title-work` gives no Desktop title instruction in a thread, `post.flow.completion` no Desktop card contract, and `stop.flow.guard` never blocks there (a thread without the feature is `quiet`).

## With the feature (`on`)

| Moment | What happens |
|---|---|
| A wake starts work | `prompt.flow.title-work` names one `rename_thread` call: `⏳ ➜ 🤖 <thread title>` (a ship order in the person's words: `⏳ ➜ 🚀`). First wake: the model prefixes the title it sees; later the hook knows the title from the transcript's last `rename_thread` and names it exactly |
| First prompt of the thread | the session-start notices (versions, budget login, orphan / backup / MCP / team lines, usage drift) never reach the model there: the dispatcher keeps every "show the user this … verbatim" piece of SessionStart in a per-session hold (`hooks/lib/thread-notice-hold.js`) and releases it at the next prompt only when that prompt is typed; a whole wake envelope, a marked thread or a prompt that opens with a relay tag (`<relay …>`, `<coordinator-relay>`, `<project_claude_message>`, any attributes: a spawn note) empties it, and a SessionStart inside a marked thread (resume, compact) drops the pieces at once. Held: ss.project.setup (version notice, usage drift), ss.plugin.update, ss.backup.stale, ss.orphan.nudge, ss.mods.load, ss.catalog.remote, ss.mcp.verify, ss.mcp.envcheck, ss.ship.verify, ss.team.changelog. A thread session started before this change (no hold marker) still gets the one request not to post them (`prompt.thread.notices`) |
| A project's instructions lack the current devops text (`devops text (v<N>)`) or "Where threads run" block | the person copies nothing: the thread runs `scripts/thread-location.js request --project <id>` and sends that message, with the exact blocks, to the coordinator (`send_message` to `@parent`, or `message_coordinator`), which writes them into the project instructions itself and answers in the thread; the thread's first reply says so in one line. The hints below are the fallback when no coordinator route works. Per project and stamp (`<value>@v<block>+t<text>`, `lib/thread-location.js` `stamp`), so a new text version asks again; while the text is still missing it repeats after a day, three times in all (`thread-seen.js` `blockDue`). Not observed live yet: that the coordinator can write its own project instructions |
| First wake of a thread in a project this machine has not hinted yet | one block (after the request above): append a short note to the first reply (in the person's language) that some entries are probably missing, which the plugin cannot verify: (1) devops is enabled once for the claude.ai account under Plugins, not per project, (2) Project settings > Memory > Project instructions: the devops text and the "Where threads run" block, (3) Environment > "Your computer" on for local threads. "Show the text" makes the thread post the FIRST fenced block of `project-instructions-snippet.md` (devops text) and the output of `scripts/thread-location.js block --project <id>` (location block for the value in effect there). Once per `chan_…` id (`~/.claude/devops-thread-seen.json`, `projects`), recorded when the block is emitted; not in a cloud container (`CLAUDE_CODE_REMOTE=true`, its state does not persist). A cloud thread WITHOUT the plugin gets the equivalent one line from the managed rules text (`scripts/cloud-rules.js`, `.claude/rules/devops.md`): only when no `devops:` skill is loaded and the prompt is a thread |
| First wake of a local thread, once per project and block version or value | one context block asks the model to look in its own context (a local thread starts with the project instructions) for the marker line `Where threads run (devops <value>, v<N>)`. Present: nothing. Missing, another value or an older version: one short hint (de + en) with the offer "show the text" (the thread then posts the script's output). Recorded in `devops-thread-seen.json` → `blockChecked` (id → `<value>@v<N>`) when the block is emitted. A project that gets the setup hint in the same prompt gets that one note only |
| A repo must change and the start folder is not its own worktree | the branch guards name a worktree per repo and thread: `git -C <repo> worktree add <repo>/.claude/worktrees/thread-<id8> -b claude/thread-<id8>-<slug>`, work by absolute path. Two threads in one folder, several folders and several repos per thread each get their own; no shared checkout is switched |
| A skill wants to ask | `AskUserQuestion` is refused with the exact instruction: every question goes on its own clickable `request_decision` card when the thread session offers that tool (not every one does) — a multi-select question as a single-choice card with the recommended combination ("Alle") first; without the tool the thread hands the questions verbatim to the coordinator (`send_message` to `@parent`, or `message_coordinator`), which puts each on its own decision card and relays the picks; only when no coordinator route works, post the questions as a numbered reply (`1. … a) …`), rename the thread to `👉 ➜ ❓ …`; the person's next message is the answer. A do-run arms its run contract from the card picks (`hooks/lib/run-contract-cards.js`) or from that reply (`hooks/lib/run-contract-thread.js`); `run-contract.md` § In a thread |
| A subagent's tool call waits on a permission | `👉` on the thread title via `rename_thread`, back to `⏳` when answered. A permission the thread's own call waits on cannot be shown: the model is blocked until the answer |
| `start_session` | refused (`pre.thread.session`): report the split to the coordinator. Subagents are allowed |
| Budget class other than `free` | never asked; *spare the window* applies unasked (`agent-proactivity-details.md` § Thread) |
| First tool call | the card contract plus one line: the card is the result reply |
| Checklist with every step done | one "card now" line |
| `render_completion_card` (tool or `--render-card`) | the visual card the Desktop draws (the same CDN template, `lib/card-widget.js` `threadCardWidget`), to be posted with ONE `post_widget` (`show_widget`, title `completion_card_body`, `text` = the `✨✨✨ <title> ✨✨✨ · <heading>` line previews and the project chat show); the full markdown rides along and is posted with `post_message` only when `post_widget` is missing or refused. Plus the exact `rename_thread` to the outcome head (`👉 ➜ 📦 …`). No `mcp__visualize__show_widget`, no `wrap_up`, no archive: a `[THREAD RESOLVE]` block says whether the thread is resolved (§ Resolved, not archived) |
| The card has actions | `[CARD DECISION]`: right after the card ONE `request_decision` with exactly the card's actions, only where the session offers that tool, once per result. `AskUserQuestion` reaches no one here. Without the tool the card keeps its buttons and the person types the answer. Not observed live: no local thread session has offered the tool so far |
| The card is posted | one status line to the coordinator (`SendMessage`, address from the newest coordinator relay in the transcript; skipped silently when unknown or refused), then "turn over": only `set_thread_resolved` may follow |
| A reply without the card while the title says ⏳ | once per prompt two exact renames for a turn that ends there: `👉 ➜ ✋ <title>` when work is still open (🔋 / 🔌 / 💻 for limit, restart, reboot), the plain title when nothing is |
| A concept page | published as an artifact, link posted in the thread and opened in Edge on a local thread (`concept-open.js open-url`); decisions and the action (`iterate`, `implement`) come back through the artifact's `db` store: one document per submit, one draft per page load, live sync between several people, a record under `.claude/concepts/<slug>/artifact.json` that `ss.concept.resume` names on every session start, and a haiku watcher agent plus a backstop cron that wake the session on a submission (`skills/auto-concept/deep-knowledge/artifact-fallback.md` § Read back, § Wake) |

Rules that differ from a Desktop session:

- **The topic is the thread's own title, never clamped.** The coordinator names a thread in the person's words and the person finds it by that name; the 30-character topic and the 42-character budget are sidebar rules.
- **No `sessionTitle` from the hook, no `set_session_title`.** That title names the local session, which the project does not show.
- **No interrupted title, no title-mismatch check.** No Stop hook can correct a title there. The stale hourglass is handled by the reply hint above.

## What the mod does itself

With the mod loaded (`claude-mods`, alpha), these steps are no longer relayed by the model. Code: `hooks/mods/thread.ts`, wired in `hooks/mods/index.tsx`; calls go through `$.mcp.call` on the thread server (no permission prompt since Claude Code 2.1.321). Each one falls back to the instruction in the table above when the call fails, answers with an error or takes longer than 8 s.

| Step | What the mod does | Fallback |
|---|---|---|
| ⏳ head at a prompt | renames to the exact title `prompt.flow.title-work` names and takes that request out of the context. The first wake (title unknown to the hooks) stays with the model | the request stays, the model renames |
| Turn ends without a card | gives back the title from before the ⏳; with open steps (`✱` / `○`) on the thread's last checklist it sets the paused head `👉 ➜ ✋` instead (`🔋` at a usage limit). Neither while a subagent or background Bash still runs | the reply hint of `post.flow.completion` |
| A permission request waits | ⏳ → 👉 until a tool call comes back or the turn ends; this covers the thread's own call too, which the model could never show | none |
| `set_thread_resolved {resolved:true}` | ⏳ / 👉 / 🧘 → 🟩, icon and name stay | none |
| `render_completion_card` | posts the widget once, sets the title head, and hands the model only what stays its own (checklist, files, coordinator line, resolve) | the full result, the model posts; after a post without an answer it looks first (below) |

The title the mod sets is not in the transcript, so it is recorded in `~/.claude/devops-band/thread-title-<session>.json`; `lastThreadTitle` takes the later of that record and the model's last `rename_thread`.

A card post without an answer is not a failed one (#1438; seen live 2026-12-29: the post landed, the model posted the card again). The mod then reads the thread for the card, up to three times. Found → posted. Still unproven → the model gets the full result behind `[CARD POST UNCONFIRMED]` and looks in the thread before it posts. Only an error answer counts as "not posted". Outcome and duration of every post: `~/.claude/devops-mods-thread-calls.jsonl`.

The thread server accepts calls from a mod (`$.mcp.call('hearthbot', …)`, seen 2026-12-29). Not observed live yet: that the permission notification fires in a Remote Control session.

## Resolved, not archived

A thread of a project ends by being **resolved** (the app's button: "Als erledigt markieren" / "Mark as done"), a session outside a project by being **archived** ("archiviert"). For the person the effect is the same (it leaves the list, and it can be brought back), the tool is not. The context decides, never the wording:

| | Session outside a project (Desktop, terminal, plain cloud) | Thread of a Claude Project (local or cloud) |
|---|---|---|
| Tool | `mcp__ccd_session_mgmt__archive_session {session_id:"self"}` | `mcp__hearthbot__set_thread_resolved {resolved:true}` |
| After a finished ship | `[SESSION ARCHIVE]` block, one call released by the card widget | `[THREAD RESOLVE]` block: one call after the card and its status line |
| Conditions | `mcp-server/lib/session-archive.js` `archiveDecision` | the same (`resolveDecision`), without "Desktop app". Any open point, test, deploy, pending work or concept leaves the thread open |
| Other cards | never | only when the work has ended and nobody owes a next step |
| The person says "archivieren" | archive | resolve |
| A coordinator note says it | denied | archive denied; resolving is reversible and may follow |
| Wrong tool | hearthbot tools do not exist there | `pre.session.archive` blocks and names the resolve call |
| Words to the person | archiviert / archived | als erledigt markiert / marked as done |

Also decided here: `ship.archiveAfterShip false` keeps the thread open too. Resolving does not touch the worktree; the branch cleanup still owns that.

## Findings that belong to another thread

A finding that lies outside the thread's own task but inside the named scope of another thread is handed over, not asked about. Routing information is reversible and costs the person nothing, so it never goes to the person as a decision (no `AskUserQuestion`, no `request_decision`, no "needs your OK" point).

- **Scope of a thread** comes from the spawn note ("a separate thread does X"), a coordinator relay, or the thread titles `list_threads` returns. Without such a source there is no owner.
- **Route**, first that works: `message_thread` to the owning thread; `message_coordinator`; on a device thread the coordinator is reached by `send_message` to `@parent` or the bridge note (same route as the instructions request above). Send what the owner needs: file and place, the symptom, the proposed fix, in two or three lines.
- **The reply** says in one line that it was forwarded and to whom ("weitergegeben" / "forwarded"), under its own heading, not among the open decisions. A forwarded finding is not applied here and not counted as a proposal.
- **No owner** (no thread's scope covers it): the finding stays what its skill makes of it, a proposal for the person (auto-polish Step 10, `skills/auto-polish/deep-knowledge/fix-phases.md` Step 10a).
- Applies to every skill that finds things on the way (auto-polish, auto-harden, auto-review). Outside a thread the rule does not apply.

## Ship

**Never announce "I continue by myself" on a self-built background shell** (#1428: it polled for a game's end and died with the session). Work paused because of a game or the load is registered: `scripts/governor/cli.js pause --note "<what is left>"`; only its exit 0 backs the announcement (`load-governor.md`). The run that continues it has no thread tools: a toast on the PC says it is done, its report comes with the thread's next message.

**A long step does not outlive the turn.** A thread session's process ends some time after its turn, and every background command of that turn dies with it (the next wake only reports "didn't finish before the previous session ended"). So a ship, a full test run or any step of more than a few minutes is never started in the background and left. Keeping the turn open is not enough either: a run that was waited on inside the turn was killed with the session after 10 to 20 minutes (2026-11-29, cause not established; the plugin updated itself twice that day, #1267 / #1268). A step that needs longer than about ten minutes therefore cannot be relied on to finish in a thread session. Say so before starting it and put the choice to the person: a shorter check, or they start the step themselves in a terminal. The same step is never started a third time after two kills. Observed 2026-11-28/29: one ship was started six times; each run was killed with the session, the checklist said "running" for hours, and the person asked three times how long it would take. Before a full local suite, read the machine load (`scripts/governor/cli.js status`): under pressure say so and name the wait, do not start a run that will hit the step limit.

A thread on this computer ships like a Desktop session. A cloud thread ships as far as the platform allows: branch push, PR, checks and squash-merge go through REST (`mcp-server/ship/lib/github.js`, switched by `CLAUDE_CODE_REMOTE=true` or the first refused `gh pr` call); the tag the proxy refuses is handed over with the exact commands for a local clone (`tag-handoff.js`). Without the plugin a cloud thread follows `skills/do-ship/deep-knowledge/manual-ship.md` § Cloud thread.

## Backlog and cleanup

GitHub stays the single backlog source: a thread that works an issue sets it In Progress (`prompt.issue.detect`), and a backlog run skips an issue that is in progress elsewhere (`skills/do-run/modes/backlog/in-progress.js`). Cleanup shows `thread-…` worktrees and `claude/thread-…` branches as their own group, never preselected for deletion; a remote-only branch without a PR counts as orphaned after 7 idle days (`mcp-server/ship/lib/hygiene.js`).

## The project chat

The coordinator shows a thread by its title, so the head a thread puts on its title appears in the project chat's thread list and thread cards without anything further. The coordinator's own summaries are its words. The text that asks it to carry a thread's card over, and the rule "one issue = one thread, no issue number in the thread title", is in `project-instructions-snippet.md` (the one source; `auto-setup` § Claude Projects hands it out).

## Not covered

- Notices that persist a "shown once" state before the model saw them are lost for the Desktop when a thread swallows them: the 6 h update cooldown of ss.plugin.update, the monthly usage-drift marker, the orphan nudge stamp, the ss.mods.load seen list, the team changelog timestamp, the ship-verify acknowledged flag. They only matter for a session that is a thread; a typed session releases them.
- The setup offer of ss.project.setup (`[ss.project.setup] New repository …`) and the cloud-update block are instructions, not "show the user" lines, and are not held.
- The project hint cannot tell whether the entries really are missing; it is a one-time prompt per machine and project, so a second machine hints again.
- Batch mode, the approval-wait of the thread's own tool call and the ship-skill title steps still name `set_session_title` in a thread. They rename the local session only, which is harmless and invisible.
- The card widget in a thread: the project chat and notifications see only its one `text` line (title + heading); the points and the answer stay in the thread, and the coordinator status line carries the outcome. Whether the widget's buttons (`sendPrompt` / `ui/message`) reach the thread is not observed live yet: the person may have to type the answer.
- A thread the coordinator renamed shows no status any more: the thread's own `rename_thread` still answers `Label set.`, but the thread list keeps the coordinator's title (seen 2026-12-22: one renamed thread, eight renames without effect, while threads it had not renamed showed theirs). The thread cannot override it and the success answer hides it; `list_threads` shows the title that counts. Hence the devops text asks the coordinator never to rename a running thread.
- The project chat: a card or a devops title there needs the coordinator to cooperate, which only project instructions can ask for.
- Attaching the person's answer and routing "devops learn" to a thread need the coordinator too: the snippet asks, nothing enforces it. The thread's own approval rule ("approval comes only from the person …") is claude.ai's system prompt, which no plugin can change; the plugin only stops adding a second gate on top of an attached message.
- Not observed live yet: the coordinator address form (`bridge:cse_<id>`), the artifact read-back from a thread, a full ship from a cloud thread, the claude.ai update click. `%TEMP%\dotclaude-mcp-heartbeats\liveness.log` records when a thread's MCP server is not attributed to its session.

## Testing

`hooks/lib/project-thread.test.js`, `hooks/lib/thread-notice-hold.test.js` (the hold, the release and the project hint), `hooks/lib/prompt-intake.test.js`, `hooks/lib/title-plan.thread.test.js`, `hooks/lib/thread-channel.test.js`, `hooks/lib/thread-rights-hard.test.js`, `hooks/pre-tool-use/main-guard.target.test.js`, and `hooks/lib/project-thread.e2e.test.js` (one thread turn through the real hook scripts and the offline renderer: feature on, feature off, and an unchanged Desktop session). Live: start a thread with "Work locally" in a project, give it a task with a file change, and check the thread list (head on the title while it works, outcome head after) and the thread's last reply (the card).
