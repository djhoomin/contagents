FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
WORKDIR /app
COPY src/token.ts src/token.ts
COPY broker/broker.ts broker/check.ts broker/
CMD ["node", "broker/broker.ts"]
