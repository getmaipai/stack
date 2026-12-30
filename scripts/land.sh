#!/usr/bin/env bash
# Land this repo's work on main: the one writer for this repo.
# Fetches, refuses unless HEAD is a fast-forward of origin/main with every
# change committed, runs the check (which takes the machine-wide lock),
# then pushes HEAD to main. Usage: bash scripts/land.sh
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "land: there are uncommitted changes. Commit them by file name, then run this again." >&2; exit 1
fi
git fetch --quiet origin main
if ! git merge-base --is-ancestor origin/main HEAD; then
  echo "land: origin/main has commits this branch lacks. Fast-forward or rebase your own branch onto origin/main, then run this again." >&2; exit 1
fi
if [[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]]; then
  echo "land: nothing to land, HEAD is already origin/main."; exit 0
fi
echo "land: checking $(git rev-list --count origin/main..HEAD) commit(s)"
if ! bash scripts/check.sh; then
  echo "land: the check failed, so nothing was pushed. Fix what it names, commit, then run this again." >&2; exit 1
fi
git push origin HEAD:main
echo "land: main is now $(git rev-parse --short HEAD)"
