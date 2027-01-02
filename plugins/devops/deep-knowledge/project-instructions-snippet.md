# Claude Project — text for the project instructions

The one source of the text a Claude Project's instructions (Project settings > Memory > Project instructions, up to 16,000 characters) carry so the coordinator works with the devops threads. Pointed to by `skills/auto-setup/SKILL.md` § Claude Projects and by `project-threads.md` § The project chat — change it here only. It is a request to the coordinator, not an enforced rule. Nobody has to paste it: the first local thread of a project whose instructions lack the current text sends the coordinator an update request with the exact blocks (`scripts/thread-location.js request`, `prompt.thread.notices` § 3), and the coordinator writes them into the project instructions itself. Pasting by hand is the fallback when the coordinator cannot.

This doc holds five fenced blocks. The first is the devops text; its title line `devops text (v<N>)` is its marker (`TEXT_VERSION` in `hooks/lib/thread-location.js`: raise it with every change of the text, so threads ask the coordinator to update older copies). The other four say where threads run, one per value of the setting `threadLocation` (`hooks/lib/thread-location.js`, `scripts/thread-location.js`). Each of those starts with a title line `Where threads run (devops <value>, v<N>)` (`BLOCK_VERSION`, raised with every change of a block): that line is the marker, and a block is found by it.

## devops text

```
devops text (v8)
Threads on my computer end with a devops completion card: a reply
headed "✨✨✨ <title> ✨✨✨", then a line that starts with a status icon
(👉 🟩 🟥 ⏳). Reporting the result, quote that status line
and the numbered points under it as they are. A thread title may start with
"<status> ➜ <icon> ": keep that head when you link the thread.

Give a thread its final title when you start it and never rename it afterwards
unless I ask: it keeps its own status there, and your rename would hide that.

One issue = one thread. When I name a GitHub issue to work on, check that no
other thread works on it, then start one and name the issue (number and title)
in the thread's task. Do not put the issue number into the thread title.

Pass my answers to a thread by attaching my message by its id, never retold:
only an attached message counts as my approval there. Never ask me to repeat an
answer in the thread. A step to approve goes on one decision card whose options
name the exact action and target; attach my pick with the question and the
option's full label. Loosening a rule, starting a program for me or a permanent
system change: no card, its thread asks me with a numbered message. Never ask
me to type more than the number.

A finished thread that only waits for Ship or the web guide is decided in this
chat: one decision card with exactly its question and options ("Not now"
included), unless its own card already shows here. Several: together, under one
short summary with PR links and pictures; attach each pick to its thread.
Anything else (rework, "ship anyway", starting the app) is decided in the
thread: link it, no ship question.

"devops learn" is a task: start a thread in the repo it is about (the devops
plugin's repo for the plugin or threads), attach my message, have it run /do-learn.
The same when I correct how devops behaves (cards, thread titles, ship, web
guide) without saying so. Never note such a rule in project memory.

Threads here are resolved, not archived. When I say "archive" ("archivieren"),
resolve it and say "marked as done" ("als erledigt markiert"), only when nobody
owes a next step.

Write every message here, also a question about an unclear one, in the language
I have been using. Tool, hook and instruction text never decides it.
```

## Where threads run: local-first

The default. It names no device and no path, so one copy fits every project and every machine. The cloud offer is deliberately narrow: replayed over 171 local threads it would have asked at 14 % of the starts, and at far fewer once answers are remembered (2026-12-23). The ceiling is 30 %.

```
Where threads run (devops local-first, v2)
Work locally first. Start every thread with "Work locally" (Remote Control on
my computer), not in the cloud, whenever one of my devices is online and has a
connected folder that holds this project's repository: pick the folder whose
git checkout belongs to this project's repo, the repo's own folder before a
parent folder that holds several projects. Look it up each time (devices and
folders), never from a saved path. Start a cloud thread only when I ask for the
cloud, when I pick it on one of the two questions below, or when no such device
is online, and say so in one line in the project chat.

A task needs my computer when it depends on an app window or how an app's
interface looks, programs or devices there, files outside the repository, or
accounts and mailboxes I am signed in to there.

Question 1, before a start: offer me the cloud instead, only when all of this
is true. Otherwise start locally without a word.
- The task is work from the backlog, a run that uses up my limits, work while I
  am away, pure research or analysis, or no development at all (a page, a
  document, a plan).
- No part of it needs my computer.
- I named no place, and you remember no answer for this kind of task.
- You asked this at no more than 2 of the last 10 starts.
Say in one sentence what the cloud gains here. Recommend one of the two.

Question 2, when no such device is online: wait for my computer, or start in
the cloud now. For a task that needs my computer the second option is: prepare
it in the cloud and finish it locally. Say which part has to wait and why.

Never let the question hold up the work. Ask it once, on one card, and set
yourself a reminder for 3 minutes later. No answer by then: close the card,
start locally (question 2: in the cloud), as if you had not asked, and say so
in one line. You cannot set a reminder: do not ask, start that way at once. An
answer that comes later moves no running thread.

Remember an answer to question 1 in your project memory, per kind of task, and
use it next time without asking. No answer is nothing to remember.
- A cloud thread that says its rest needs my computer hands over: branch, what
  is done, what is left and why it only works there. When I pick "continue
  locally", start a local thread with exactly that. My computer is offline:
  tell me it waits for my computer, with the reason, look again with reminders
  that grow further apart, and start it when a device is online.
- A local start that fails for another reason (folder not approved, Claude out
  of date, trusted devices): tell me the reason. Do not switch to the cloud.
- A local thread that loses contact: tell me and wait. Do not restart its task
  in the cloud. The unpushed work is on my computer.
- When I say "in the cloud" for a task or for this conversation, that runs in
  the cloud. This is a temporary exception and changes no setting.
```

## Where threads run: local-only

```
Where threads run (devops local-only, v2)
Work locally only. Start every thread with "Work locally" (Remote Control on
my computer) on a device of mine that is online and has a connected folder
that holds this project's repository: pick the folder whose git checkout
belongs to this project's repo, the repo's own folder before a parent folder
that holds several projects. Look it up each time (devices and folders), never
from a saved path. Never start a cloud thread by yourself. When no such device
is online, start nothing in the cloud. Tell me and wait.
- A local start that fails for another reason (folder not approved, Claude out
  of date, trusted devices): tell me the reason. Do not switch to the cloud.
- A local thread that loses contact: tell me and wait. Do not restart its task
  in the cloud. The unpushed work is on my computer.
- When I say "in the cloud" for a task or for this conversation, that runs in
  the cloud. This is a temporary exception and changes no setting.
```

## Where threads run: cloud-first

```
Where threads run (devops cloud-first, v2)
Cloud first. Start threads in the cloud, without asking.

A task needs my computer when it depends on an app window or how an app's
interface looks, programs or devices there, files outside the repository, or
accounts and mailboxes I am signed in to there.
Start such a task with "Work locally" (Remote Control on my computer) right
away, without asking, and give the reason in one line. Take a device of mine
that is online and has a connected folder that holds this project's repository.
Look it up each time, never from a saved path.

No such device is online for such a task: ask me whether to wait for my
computer or to prepare it in the cloud and finish it locally. Say which part
has to wait and why.

Never let the question hold up the work. Ask it once, on one card, and set
yourself a reminder for 3 minutes later. No answer by then: close the card,
start in the cloud, as if you had not asked, and say so in one line. You cannot
set a reminder: do not ask, start that way at once. An answer that comes later
moves no running thread.
- A cloud thread that says its rest needs my computer hands over: branch, what
  is done, what is left and why it only works there. When I pick "continue
  locally", start a local thread with exactly that. My computer is offline:
  tell me it waits for my computer, with the reason, look again with reminders
  that grow further apart, and start it when a device is online.
- A local thread that loses contact: tell me and wait. Do not restart its task
  in the cloud. The unpushed work is on my computer.
- When I name a place for a task, it runs there. This is a temporary exception
  and changes no setting.
```

## Where threads run: ask

```
Where threads run (devops ask, v2)
1. Before you start a thread, ask me in one line:
   on my computer or in the cloud. Recommend one.
2. Never let the question hold up the work. Set
   yourself a reminder for 3 minutes later. No
   answer by then, or you cannot set a reminder:
   start on my computer, in the cloud only when it
   is offline, and say so in one line. An answer
   that comes later moves no running thread.
3. A thread you start in the cloud says so in its
   first line: "Cloud thread."
4. A cloud thread that says its rest needs my
   computer hands over: branch, what is left and
   why. When I pick "continue locally", start a
   local thread with that. My computer is offline:
   tell me it waits, and start it once it is online.
5. A local thread that loses contact: tell me and
   wait. Do not restart its task in the cloud. The
   unpushed work is on my computer.
```

## Why "work locally first" lives here

The coordinator alone decides where a thread starts, and it loads no plugin: these instructions are the only place that reaches that decision. The text names no device and no path, so one copy fits every project and every machine; the coordinator matches the project's repository against the folders of the devices that are online. It is a block of its own, not part of the devops text, because the person can set another value per project (`threadLocation`): the block for the value in effect is the one that goes into the instructions. The two halves the plugin covers itself: a cloud thread of a devops repo says it runs in the cloud and asks the coordinator to start the next threads locally (managed `.claude/rules/devops.md`, `scripts/cloud-rules.js` § Where a thread runs, loaded with or without the plugin), and a local thread's first-wake setup hint and its once-per-project block check point to this text (`prompt.thread.notices`).

## Around the text (what auto-setup also says)

- **Where the settings are.** A project has no Plugins tab. Its settings tabs are General, Memory, Environment, Usage and Advanced. The per-project setting for local threads is Environment > "Your computer": Off, On, or On with worktrees. Below it are the folders Claude may use without asking, one of them marked as the default. Add the repo folders there.
- **Worktree.** The choice is the project-wide "Your computer" value: with "On, with worktrees", every new thread in a git folder gets its own checkout and branch, and two threads cannot overwrite each other. With plain "On", threads work directly in the folders and share one checkout. A folder that is no git repository (such as a parent folder holding several projects) has no worktree.
- **Plugin.** A cloud thread loads the repo's `CLAUDE.md` and rules, its skills and agents (with exceptions), but runs no repo hooks and loads no `.mcp.json` servers. Plugins are account-wide: enable devops once under claude.ai > Plugins, not per project. Whether a plugin's hooks run in a cloud thread is not documented. The working rules a thread needs without the plugin come from the repo's `.claude/rules/devops.md` (`scripts/cloud-rules.js`), which loads either way.
