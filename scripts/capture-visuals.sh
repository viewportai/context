#!/usr/bin/env bash
# Regenerate the README GIFs in docs/assets/ from the real software. Needs vhs (https://github.com/charmbracelet/vhs)
# and gifsicle, and a build (`make build`). Run from the repository root.
set -euo pipefail
cd "$(dirname "$0")/.."
for tape in docs/assets/context-quickstart.tape docs/assets/context-cli.tape; do
  vhs "$tape"
done
for gif in docs/assets/context-quickstart.gif docs/assets/context-cli.gif; do
  gifsicle -O3 --colors 64 --batch "$gif"
done
ls -l docs/assets/*.gif
