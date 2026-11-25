# Contagents

Contagents takes a query and a credential, works out the least access the job needs, and runs it in a fresh pi container with only that access. Container images are cached and reused between requests that need the same packages.

1. A bearer token identifies a principal, and `config.json` says what that principal may use.
2. A planner model with no tools proposes the tools, packages, folders and service rules for the query. It sees only what the caller holds.
3. Plain code checks the proposal against the policy. Anything outside it is denied.
4. The image comes from the hot store (local Docker), the cold store (a local registry), or a new build.
5. Pi runs on its own isolated network. The only thing it can reach is the broker, which holds the real keys and enforces the run's signed token.

## Set up

You need Node 24 or newer and Docker 28 or newer. On macOS with Colima, every granted folder and this project must be inside your home folder.

```sh
mkdir -p ~/contagents-conf && cp config.example.json ~/contagents-conf/config.json
printf 'ANTHROPIC_API_KEY=...\nGITHUB_TOKEN=...\n' > ~/contagents-conf/secrets.env && chmod 600 ~/contagents-conf/secrets.env
node src/cli.ts token     # put the hash in config.json and keep the token
node src/cli.ts serve ~/contagents-conf/config.json
CONTAGENTS_TOKEN=... node src/cli.ts run "Summarise the March report"
```

Edit the folder paths in `config.json` first. Folders must be real directories that do not overlap each other or the folder holding `config.json`. The config and `secrets.env` sit together, and `state/` is created beside them.

Role, principal, folder and package changes apply to the next request. Provider, service, model, secret and limit changes need a restart. To use a local OpenAI-compatible server, point `models` at the `local` provider.

## API

`POST /v1/runs` on 127.0.0.1 takes `{"query": "..."}` and a bearer token. It returns `run_id`, `status`, `answer`, the `plan` that was granted, and `cache` (`base`, `hot`, `cold` or `built`). Put a TLS proxy in front before exposing it beyond one machine.

Every accepted request is recorded in the `runs` table of `state/contagents.db`, including the query text. The broker's request log is in `docker logs contagents-main-broker`.

## Cold store cleanup

The registry is never pruned automatically. With the server stopped, this empties it, and images are rebuilt when they are next needed.

```sh
docker rm -f contagents-main-registry && docker volume rm contagents-main-registry
```

## Limits

Containers share a kernel, so a kernel exploit would escape. The router can control Docker, which makes it equivalent to root on its host. An agent with private data and a writable service can move data between them within the caller's grants. `FUTURE.md` lists the deferred work.

## Tests

`npm run test:unit` needs only Node. `npm test` also needs Docker, and it uses a fake model so it needs no key.
