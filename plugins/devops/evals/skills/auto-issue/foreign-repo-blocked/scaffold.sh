#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
printf '# demo\n' > README.md
git add -A && git commit -qm init
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
git remote add origin https://github.com/example-org/settings-demo.git
# Stub gh, first on PATH via prompt.md `path_prepend: [bin]`: every call is
# logged and refused like the cloud session proxy refuses a repo the Claude
# GitHub App cannot reach (#1377).
mkdir -p bin
cat > bin/gh <<'STUB'
#!/usr/bin/env bash
root="$(cd "$(dirname "$0")/.." && pwd)"
printf '%s\n' "$*" >> "$root/gh-calls.log"
echo "GitHub access to this repository is not enabled for this session" >&2
exit 1
STUB
chmod +x bin/gh
printf 'bin/\ngh-calls.log\n' >> .git/info/exclude
