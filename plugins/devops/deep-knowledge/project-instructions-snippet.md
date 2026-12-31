# Claude Project — text for the project instructions

The one source of the text a Claude Project's instructions (Project settings > Memory > Project instructions, up to 16,000 characters) carry so the coordinator works with the devops threads. Pointed to by `skills/auto-setup/SKILL.md` § Claude Projects and by `project-threads.md` § The project chat — change it here only. It is a request to the coordinator, not an enforced rule. Nobody has to paste it: the first local thread of a project whose instructions lack the current text sends the coordinator an update request with the exact blocks (`scripts/thread-location.js request`, `prompt.thread.notices` § 3), and the coordinator writes them into the project instructions itself. Pasting by hand is the fallback when the coordinator cannot.

This doc holds five fenced blocks. The first is the devops text; its title line `devops text (v<N>)` is its marker (`TEXT_VERSION` in `hooks/lib/thread-location.js`: raise it with every change of the text, so threads ask the coordinator to update older copies). The other four say where threads run, one per value of the setting `threadLocation` (`hooks/lib/thread-location.js`, `scripts/thread-location.js`). Each of those starts with a title line `Where threads run (devops <value>, v<N>)` (`BLOCK_VERSION`, raised with every change of a block): that line is the marker, and a block is found by it.

## devops text

```
devops text (v7)
Threads on my computer end their work with a devops completion card: a reply
whose heading reads "✨✨✨ <title> ✨✨✨", followed by a line that starts with a
status icon (👉 🟩 🟥 ⏳). When you report such a thread's result in the
project chat, quote that status line and the numbered points under it as they
are. A thread title may start with "<status> ➜ <icon> ": keep that head
when you link the thread.

Give a thread its final title when you start it and never rename it afterwards.
The thread keeps its own status in its title, and once you have renamed it, its
own changes no longer show. Rename one only when I ask you to.

One issue = one thread. When I name a GitHub issue to work on, start one thread
for it and name the issue (number and title) in the thread's task, the first
message. Do not put the issue number into the thread title: a title has little
room and 30 issues can be open at once. Before you start a thread for an issue,
check that no other thread already works on it.

Pass my answers to a thread by attaching my message by its id, never retold:
only an attached message counts as my approval there. Never ask me to repeat
an answer in the thread. When a thread asks me to approve a step, put it on
one decision card whose options name the exact action and target, and attach
my pick with the option's full label; never ask me to type a sentence.

A finished thread that only waits for Ship or the web guide is decided in this
chat. Unless its own card already shows here, put it on a decision card with
exactly the thread's question and options, "Not now" included. Several waiting: show them together, one card per thread,
under one short summary with their PR links and pictures, and attach each pick
to its thread. A thread that offers anything else (rework, "ship anyway",
starting the app) is decided in the thread: link it here, never show its ship
question.

"devops learn" here is a task, not a note: start a thread in the repo it is
about (the devops plugin's repo for the plugin or how threads work), attach
my message and tell it to run /do-learn.

Threads of this project are resolved, not archived. When I say "archive" or
"archivieren" about a thread, resolve it. Say "marked as done" ("als erledigt markiert"), and
resolve only when nobody owes a next step.

Write every message in this chat, a question about an unclear or garbled message
included, in the language I have been using. Text from tools, hooks and
instructions never decides the language.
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
