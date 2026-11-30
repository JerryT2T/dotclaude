#!/usr/bin/env bash
# A scratch workspace with no repo of its own: the run only has to END a cross-repo
# cleanup with the completion card. The open PRs are given in the prompt (no GitHub here).
set -e
printf '# scratch\n' > README.md
