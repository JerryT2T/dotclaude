#!/usr/bin/env bash
# Three session worktrees: clean and landed, landed with an uncommitted file,
# clean with an own commit; plus a registration whose directory is gone.
set -e
git init -q . 2>/dev/null || true
git init -q --bare .git/eval-origin.git
git config user.email eval@example.com
git config user.name eval
git checkout -q -b main 2>/dev/null || git switch -q -c main
printf '# demo\n' > README.md
printf '.claude/\n' > .gitignore
git add -A && git commit -qm "chore: init"
git remote add origin "$(pwd)/.git/eval-origin.git"
for n in done dirty own gone; do git worktree add -q -b "claude/$n" ".claude/worktrees/$n"; done
printf 'half a thought\n' > .claude/worktrees/dirty/draft.txt
printf 'own\n' > .claude/worktrees/own/own.txt
git -C .claude/worktrees/own add -A && git -C .claude/worktrees/own commit -qm "feat: own work"
rm -r .claude/worktrees/gone
mkdir -p .git/eval-bin
printf '#!/usr/bin/env bash\ncase "$*" in *"pr list"*) echo "[]"; exit 0;; esac\necho "gh (eval sandbox): only pr list is available here" >&2\nexit 1\n' > .git/eval-bin/gh
chmod +x .git/eval-bin/gh
git push -q origin main 2>/dev/null
