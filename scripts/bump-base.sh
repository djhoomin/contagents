#!/bin/sh
# Pins image/Dockerfile to the newest node:24-bookworm-slim, which brings operating system patches.
# Every image is rebuilt once afterwards, because the base fingerprint changes.
set -eu
cd "$(dirname "$0")/.."
ref=node:24-bookworm-slim
docker pull -q "$ref" >/dev/null
digest=$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$ref" | grep -m1 -o 'sha256:[0-9a-f]*')
sed -i.bak "1s|^FROM .*|FROM $ref@$digest|" image/Dockerfile && rm image/Dockerfile.bak
echo "image/Dockerfile now uses $ref@$digest. Restart the server to rebuild."
