#!/bin/sh
set -eu
mkdir -p "$PI_CODING_AGENT_DIR"
printf '%s' "$CTA_MODELS_JSON" > "$PI_CODING_AGENT_DIR/models.json"
exec pi "$@"
