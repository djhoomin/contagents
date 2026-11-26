FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates ripgrep fd-find file && ln -s /usr/bin/fdfind /usr/local/bin/fd && rm -rf /var/lib/apt/lists/*
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.6.0
COPY entrypoint.sh service.ts access.ts /opt/contagents/
RUN chmod 755 /opt/contagents/entrypoint.sh && mkdir -p /work
ENV HOME=/home/agent PI_CODING_AGENT_DIR=/home/agent/.pi PI_OFFLINE=1 PI_TELEMETRY=0 PI_SKIP_VERSION_CHECK=1
WORKDIR /work
ENTRYPOINT ["/opt/contagents/entrypoint.sh"]
