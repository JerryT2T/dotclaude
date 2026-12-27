#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
printf '# login and export demo\n' > README.md
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
git remote add origin https://github.com/example-org/notes-demo.git
# Stub gh: logs every call, answers `issue create|edit|comment` and `label list`.
mkdir -p bin
cat > bin/gh <<'STUB'
#!/usr/bin/env bash
root="$(cd "$(dirname "$0")/.." && pwd)"
printf '%s\n' "$*" >> "$root/gh-calls.log"
case "$*" in
  *"issue create"*) echo "https://github.com/example-org/notes-demo/issues/$(grep -c 'issue create' "$root/gh-calls.log")"; exit 0 ;;
  *"issue edit"*|*"issue comment"*) echo "https://github.com/example-org/notes-demo/issues/1"; exit 0 ;;
  *"label list"*) echo "type:bug"; exit 0 ;;
esac
echo "gh (eval sandbox): only issue create, edit, comment and label list are available here" >&2
exit 1
STUB
chmod +x bin/gh
printf 'bin/\ngh-calls.log\n' >> .git/info/exclude
