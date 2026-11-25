#!/bin/sh
# Links the contagents command and runs setup. Works on macOS and Linux, and is safe to run again.
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ]; then
  echo "Node 24 or newer is needed. Install it from https://nodejs.org or with your package manager." >&2
  exit 1
fi
bin="${CONTAGENTS_BIN:-$HOME/.local/bin}"
mkdir -p "$bin"
if [ -e "$bin/contagents" ] && [ ! -L "$bin/contagents" ]; then
  echo "$bin/contagents already exists and is not a link, so it was left alone." >&2
  exit 1
fi
[ -x "$here/src/cli.ts" ] || chmod +x "$here/src/cli.ts"
ln -sf "$here/src/cli.ts" "$bin/contagents"
echo "Linked $bin/contagents."
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Add this line to your shell profile, then open a new terminal:"; echo "  export PATH=\"$bin:\$PATH\"" ;;
esac
exec "$here/src/cli.ts" setup
