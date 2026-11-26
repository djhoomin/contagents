# Identity design note

This note covers [#2 OIDC or SSO tokens](https://github.com/djhoomin/contagents/issues/2), [#3 Delegated credentials](https://github.com/djhoomin/contagents/issues/3) and [#1 Slack adapter](https://github.com/djhoomin/contagents/issues/1). Every external fact has a link, and anything I could not confirm from a primary source is marked **(unverified)**.

## Summary

For #2, the server accepts a JWT from a configured OIDC issuer next to the static tokens, verifies it with `node:crypto` against a cached JWKS, and maps a groups claim to roles. It accepts an access token for a Contagents API where the provider issues one as a JWT (Entra ID, Okta custom servers, Auth0, Keycloak) and the ID token where it cannot (Google, Okta's org server). `contagents login` uses the device authorization grant. GitHub cannot be an identity provider, because it issues no ID tokens.

For #3, a service gains a `delegated` block. Each principal links an account through an authorization code flow with PKCE that redirects to the server's own loopback address. Tokens are stored under envelope encryption with a key file outside `secrets.env`. Before a run, the router refreshes the token and seals it into the HMAC-signed run token, so the broker keeps no token store and the agent only ever holds ciphertext. GitHub App user tokens are the worked example.

For #1, a separate `contagents slack` process uses Socket Mode with Node's built-in `WebSocket`. One adapter token may act only for Slack users mapped in the server's config, and the server still checks that the approver is the caller.

One fix serves all three. `runner.start` passes the whole of `secrets.env` to the broker container with `--env-file`, so an OAuth client secret or a Slack token placed there would reach a container. The broker should receive only the variables named by `providers.*.keyEnv` and `services.*.auth.secretEnv`, passed with `-e NAME` as `CTA_HMAC` already is.

## #2 OIDC or SSO tokens

### Problem

Static tokens are added, rotated and revoked by hand, and roles cannot follow the groups people already have in an identity provider.

### Constraints

JWT and JWKS handling must use `node:crypto` and `fetch`. `authenticate` in `src/policy.ts` is synchronous, while a JWKS lookup is not. `handle` in `src/server.ts` reloads the config every turn and treats a missing principal as revoked, and group mappings must behave the same way. Static tokens stay for scripts. The server listens on 127.0.0.1 and refuses other `Host` headers.

### Options

| Question | Option | Trade-off |
|---|---|---|
| Which token | ID token with `aud` set to the CLI's client ID | Every OIDC provider issues one, and Kubernetes uses it because it can be checked locally ([Kubernetes](https://kubernetes.io/docs/reference/access-authn-authz/authentication/#openid-connect-tokens)). The server then acts as the client the token was meant for. |
| | Access token with `aud` set to a Contagents API | This is the correct OAuth shape, and Entra says an API must accept only tokens with its own `aud` ([Entra access tokens](https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens)). Some providers issue opaque access tokens, and Entra tokens for Microsoft Graph cannot be validated (same page). |
| Login | Device authorization grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)) | It needs no listener and works over SSH. A code can be phished ([section 5.4](https://www.rfc-editor.org/rfc/rfc8628#section-5.4)). |
| | Authorization code with PKCE on a loopback port | It is smoother in a browser and fails on a headless machine. |

| Provider | Device flow | Groups in tokens |
|---|---|---|
| Google | Yes, for `openid`, `email`, `profile` and a few Drive and YouTube scopes ([device flow](https://developers.google.com/identity/protocols/oauth2/limited-input-device)). The sign-in variant returns an `id_token` ([TV sign-in](https://developers.google.com/identity/gsi/web/guides/devices)). | None. The `hd` claim names the Workspace domain ([Google OIDC](https://developers.google.com/identity/openid-connect/openid-connect)). |
| Entra ID | Yes, with `id_token` for `openid` and a refresh token for `offline_access` ([device code](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code)). | `groupMembershipClaims` adds `groups` to ID and access tokens, up to 200 in a JWT ([optional claims](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims)). |
| Okta | Yes, on org and custom servers ([device grant](https://developer.okta.com/docs/guides/device-authorization-grant/main/)). | Custom servers put `groups` in both tokens, and the org server only in the ID token ([groups claim](https://developer.okta.com/docs/guides/customize-tokens-groups-claim/main/)). |
| Auth0 | Yes ([device flow](https://auth0.com/docs/get-started/authentication-and-authorization-flow/device-authorization-flow)). | Only through an Action, and access tokens need a namespaced claim name ([custom claims](https://auth0.com/docs/secure/tokens/json-web-tokens/create-custom-claims)). |
| Keycloak | Yes, as a client toggle ([Red Hat build of Keycloak 26.4](https://docs.redhat.com/it/documentation/red_hat_build_of_keycloak/26.4/html/server_administration_guide/assembly-managing-clients_server_administration_guide)). | A Group Membership mapper ([Javadoc](https://www.keycloak.org/docs-api/26.8.2/javadocs/org/keycloak/protocol/oidc/mappers/GroupMembershipMapper.html)). Its ID and access token options are **(unverified)**. |
| GitHub | Yes, once enabled ([OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)). | GitHub "does not issue ID tokens for users or apps" ([discovery endpoints](https://docs.github.com/en/apps/github-authentication-discovery-endpoints)). |

### Recommendation

Accept one JWT kind per issuer, chosen by `token`. Use `"access"` with Entra (expose an API and request its scope), Okta custom servers, Auth0 with an API audience and Keycloak. Use `"id"` with Google and the Okta org server. Validation is identical, and only the field the CLI keeps differs. Google has no groups, so its mapping uses `email` and requires `email_verified`, which suits a small team.

### Design

```json
"oidc": {
  "entra": {
    "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
    "clientId": "<cli-app-id>",
    "audience": "<api-app-id>",
    "token": "access",
    "scopes": ["openid", "offline_access", "api://contagents/run"],
    "algorithms": ["RS256"],
    "claim": "groups",
    "roles": { "<group-object-id>": ["analyst"], "<other-group-id>": ["analyst", "triager"] }
  }
}
```

A new `src/oidc.ts` of about 150 lines works in six steps.

1. Discovery fetches `<issuer>/.well-known/openid-configuration` and requires its `issuer` to match exactly ([OIDC Discovery 4.3](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderConfigurationValidation)). URLs must be https, except loopback hosts for tests. Fetches use `redirect: 'error'`, a 5 second timeout and a 64 KB cap.
2. Keys are cached per issuer for the `Cache-Control` max-age, bounded between 5 minutes and 24 hours. An unknown `kid` triggers a refetch at most once a minute per issuer, shared by concurrent requests. After a failed fetch, the last good keys serve for up to 24 hours.
3. The header check refuses any `alg` outside `algorithms`, which defaults to `RS256` and `ES256`. `none` and `HS*` have no entry in the verification table, so they cannot pass. The table ties each algorithm to a key type and curve, and the JWK must match it, with `use` equal to `sig` and `alg` equal to the header's when present. A public key is therefore never used as an HMAC secret ([RFC 8725 3.1](https://www.rfc-editor.org/rfc/rfc8725#section-3.1)). Headers with `crit`, `jku`, `x5u` or `jwk` are refused.
4. The signature is checked with `createPublicKey({ key: jwk, format: 'jwk' })` and `crypto.verify`, with `dsaEncoding: 'ieee-p1363'` for ECDSA ([Node crypto](https://nodejs.org/api/crypto.html#cryptoverifyalgorithm-data-key-signature-callback)).
5. `iss` must equal the issuer and `aud` must contain the audience. With several audiences, `azp` must equal the client ID ([OIDC Core 3.1.3.7](https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation)). `exp` is required, `nbf` and `iat` are checked when present, and skew is 60 seconds. Tokens over 8 KB are refused unparsed.
6. The claim may be a string or an array. Above 200 groups Entra sends an overage marker instead, and the server refuses with a hint to use "Groups assigned to the application". The principal name is `<issuer-name>:<sub>`, because email addresses get reused.

The code changes are these.

- In `src/policy.ts`, `authenticate` becomes async and returns `{ principal, issuer?, groups? }`. A JWT has two dots and a static token none. A new `rolesOf(config, identity)` returns `principals[name].roles` or the union of `oidc[issuer].roles[group]`, and `grantsFor` takes that list. `loadConfig` validates `oidc`.
- In `src/server.ts`, `route` awaits `authenticate` and passes the identity to `handle`. Both revocation checks become `rolesOf(now, identity).length === 0`, so removing a mapping denies the next run and the next turn. A new unauthenticated `GET /v1/login` returns each issuer's public settings for the CLI.
- In `src/home.ts`, `readToken` becomes async and tries `CONTAGENTS_TOKEN`, then `login.json` (refreshed when it expires within 60 seconds), then the `token` file.
- In `src/cli.ts`, `contagents login [issuer]` prints `verification_uri` and `user_code` and polls, waiting `interval` seconds, adding 5 on `slow_down` and stopping on `access_denied` or `expired_token` ([RFC 8628 3.5](https://www.rfc-editor.org/rfc/rfc8628#section-3.5)). It writes `login.json` with mode 0600. `contagents logout` deletes it.

On localhost nothing else changes. If the server is exposed, it needs TLS in front, a configured public host for the `Host` check, a rate limit on 401 responses, and a browser login for the dashboard, because pasting a token that expires hourly is poor.

### Threats it still leaves

A stolen JWT works until `exp`, which is 60 to 90 minutes for Entra ([access tokens](https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens)), since the server never calls the provider per request. Whoever controls group membership in the provider controls Contagents roles. `login.json` holds a refresh token readable by the same user, as the `token` file is today. A device code can be phished.

### Test plan

Unit tests in `test/unit.test.ts` make RSA, EC and Ed25519 keys with `generateKeyPairSync`, export them as JWKs and sign with `crypto.sign`. A test named "a JWT is refused for every header and claim fault" covers `alg: none`, `HS256` signed with the RSA public key, a key type that does not match `alg`, an unknown `kid`, a `jku` header, the wrong `iss` and `aud`, several audiences without `azp`, `exp` 61 seconds past, `nbf` 61 seconds ahead and a tampered payload, and shows that 59 seconds of skew passes. Another test checks that `rolesOf` follows a mapping change and refuses an overage token.

The fake identity provider is a `node:http` server on 127.0.0.1 port 0. It serves discovery, a rotatable JWKS, a device endpoint, and a token endpoint that answers `authorization_pending` twice and `slow_down` once before issuing tokens. It counts JWKS hits. A test in `test/docker.test.ts` named "an OIDC token authenticates, maps groups and follows the config" checks that a mapped group answers, an unmapped one gets 403, and removing the mapping denies the next run. It also rotates the key, expects one extra JWKS fetch, and expects 20 tokens with random `kid` values to cause at most one more. A CLI test runs `node src/cli.ts login` with a temporary `CONTAGENTS_HOME` and checks the 0600 mode and that `contagents runs` works.

### Open questions

Should a principal entry bind one subject, so one person can be revoked without waiting for expiry? Does Google's device token endpoint need the client secret **(unverified)**? Does the dashboard login belong in this issue?

### Rough effort

About 4 days, split across `oidc.ts`, the policy and server changes, the CLI, and tests with one real provider.

## #3 Delegated credentials

### Problem

Each brokered service uses one shared secret, so GitHub cannot tell callers apart and the shared account needs everyone's permissions.

### Constraints

The agent must never see a usable token. The broker is reachable by hostile agents and should hold as little as possible. The run token is HMAC-signed base64 JSON, so the agent can read its claims. The broker reads a read-only config written at start and gets secrets as environment variables.

### Options

| Question | Option | Trade-off |
|---|---|---|
| GitHub credential | GitHub App user token | It has only "permissions that both the user and the app have", lasts 8 hours, refreshes for 6 months and supports PKCE with S256 ([user tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)). |
| | Fine-grained personal access token pasted by the user | It needs no app, has no refresh, and its expiry and revocation are manual. |
| Redirect | Server callback at `http://127.0.0.1:8787/v1/links/callback` | One fixed URI, and the PKCE verifier stays in the server. RFC 8252 allows loopback redirects and prefers the IP literal ([7.3 and 8.3](https://www.rfc-editor.org/rfc/rfc8252#section-7.3)). GitHub OAuth apps accept a loopback port that differs from the registered one ([OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)), and whether GitHub Apps do is **(unverified)**. |
| | CLI listener on an ephemeral loopback port | It works with a remote server, and the code and verifier pass through the CLI. |
| Token to broker | Broker holds the store, key and client secret | The broker becomes a prize reachable from every agent. |
| | Router writes per-run files into the broker mount | Plaintext lands on disk and needs cleanup after crashes. |
| | Router seals the token into the run token | No new state, and the token lives as long as the run token. |

### Recommendation

Use a GitHub App, link through the server's loopback callback with PKCE, store tokens under envelope encryption and seal the access token into the run token. `contagents link github --token` takes a fine-grained token as the fallback.

### Design

```json
"github": {
  "description": "GitHub REST API",
  "baseUrl": "https://api.github.com",
  "headers": { "user-agent": "contagents", "accept": "application/vnd.github+json" },
  "auth": { "header": "authorization", "prefix": "Bearer " },
  "delegated": {
    "authorizeUrl": "https://github.com/login/oauth/authorize",
    "tokenUrl": "https://github.com/login/oauth/access_token",
    "accountUrl": "https://api.github.com/user",
    "revokeUrl": "https://api.github.com/applications/{clientId}/grant",
    "clientId": "Iv23li...",
    "clientSecretEnv": "GITHUB_APP_CLIENT_SECRET"
  }
}
```

A delegated service has no `secretEnv`, and the filtered broker environment keeps the client secret in the router.

- `POST /v1/links/<service>` creates a pending link with state, verifier, principal and a ticket, valid for 10 minutes, and returns `http://127.0.0.1:8787/v1/links/start/<ticket>`.
- `GET /v1/links/start/<ticket>` sets an HttpOnly `SameSite=Lax` cookie and redirects to GitHub with an S256 `code_challenge` ([RFC 7636](https://www.rfc-editor.org/rfc/rfc7636)).
- `GET /v1/links/callback` needs the cookie, consumes the state once, exchanges the code, reads the login from `accountUrl`, stores the tokens and shows which GitHub account joined which principal. The cookie stops an attacker from sending someone their own authorize URL to attach the victim's GitHub account to the attacker's principal on a shared server.
- `GET /v1/links` lists links and `DELETE /v1/links/<service>` revokes one. The CLI gets `link`, `unlink` and `links`.

A `links` table in `src/db.ts` holds `principal`, `service`, `account`, `kek_id`, `wrapped_dek`, `ciphertext`, `access_exp` and `refresh_exp`. A random 32 byte data key encrypts the tokens with AES-256-GCM, and a key encryption key in `~/.contagents/link.key` (mode 0600, made by `contagents setup`) wraps it with AES-256-GCM. Both use the principal, service and key ID as additional data, so a row copied to another principal fails to decrypt. Rotation rewraps data keys only. This protects database copies and backups, and does nothing against code running as the same user.

The run flow is as follows.

1. In `handle`, after `check()` and before `images.acquire`, a new `credentialsFor(principal, plan.services, config)` loads each delegated link. A missing link ends the run with 403 `not_linked` and "Run contagents link github first.", before any image or agent. Cached and approved plans pass the same point.
2. A token that expires within `runTimeoutMs` plus 60 seconds is refreshed. GitHub invalidates the old refresh token on each use ([refreshing tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)), so refreshes are serialised per principal and service, and the new pair is written in one transaction. `invalid_grant` deletes the row and returns `not_linked`.
3. `sign` in `src/token.ts` gains `principal` and `creds`. Each credential is AES-256-GCM ciphertext under `hkdfSync('sha256', secret, '', 'contagents creds v1', 32)` ([Node hkdfSync](https://nodejs.org/api/crypto.html#cryptohkdfsyncdigest-ikm-salt-info-keylen)), with the run ID and service as additional data.
4. In `broker/broker.ts`, a delegated service opens `claims.creds[name]` after `allowedService` passes, and refuses with 403 when it is missing. A forged token fails the HMAC, and the broker has no store to pick another principal's token from.

Unlinking calls `DELETE /applications/{client_id}/grant`, which removes every token the app holds for that user ([OAuth application API](https://docs.github.com/en/rest/apps/oauth-applications)), and then deletes the row. A running run's sealed token is then refused by GitHub on its next call. If the revoke call fails, the CLI says so and points at GitHub's settings, and the sealed copy dies with the run token within `runTimeoutMs` plus 30 seconds. Startup cleanup deletes links of principals that left the config.

### Threats it still leaves

Code running as the server's user can read the key file, the database and the client secret. A prompt-injected agent acts as the user within the plan's path rules, and GitHub's audit log shows the user. The broker's path check is the only limit narrower than the app's permissions. A leaked run secret exposes the sealed tokens of active runs.

### Test plan

Unit tests check that sealing round-trips and fails for another run ID, service or secret, that decryption fails after changing a row's principal or the key file, and that `loadConfig` refuses a delegated service with `secretEnv`.

In `test/docker.test.ts`, the existing fake upstream gains a fake GitHub that redirects authorize straight to the callback, checks that the verifier hashes to the challenge, issues rotating refresh tokens, returns a login from `/user` and kills tokens on `DELETE /applications/:id/grant`. The tests are these.

- "each principal's run uses its own linked account" checks `serviceAuth` for A's and B's tokens.
- "a forged run token cannot pick another principal's credential" expects 401 from the broker.
- "an unlinked principal stops before an agent starts" expects 403 and an unchanged `agents` count.
- "two runs refresh an expiring token once" expects one refresh call and two answers.
- "unlinking revokes upstream and the running run's next call fails" expects that outcome.
- "no linked token or client secret reaches a container" inspects the broker and agent environments for the secret and for `ghu_`.

### Open questions

Should the key live in the macOS Keychain or the Linux secret service through their command line tools? Does this table move to the shared store in the multiple hosts issue? Should unlinking abort running runs, which needs runs tracked by principal?

### Rough effort

About 5 days, split across the link flow and storage, sealing and the broker, refresh and revocation, and tests.

## #1 Slack adapter

This section is short, because the owner cannot test Slack right now.

### Problem

People who do not use a terminal have no way in, and approvals fit a button in a thread.

### Constraints

The adapter needs no public URL. Slack messages and agent answers are untrusted. Slack tokens must never reach a container. Anything posted is stored by Slack.

### Options

| Option | Trade-off |
|---|---|
| One static token per principal, held by the adapter | No server change. The adapter holds many secrets, and OIDC users have no static token to give it. |
| One adapter token that may act for mapped users | One secret, the server enforces the mapping, and one config edit cuts the adapter off. A compromised adapter acts as every mapped user, as in the first option. |

### Recommendation

Use one adapter token whose principal carries an `actsFor` map in the server's config.

### Design

```json
"slack": { "tokenSha256": "<hash>", "roles": [], "actsFor": { "slack:T0123:U0456": "alice" } }
```

In `route`, a principal with `actsFor` must send `x-contagents-for: slack:<team>:<user>`. The server swaps in the mapped principal, records `via` on the run, and returns 403 for an unmapped ID before anything runs. Approval keeps its check that the approver is the run's principal.

`contagents slack` runs `src/slack.ts`. It reads `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN` from `secrets.env`, calls `apps.connections.open` with the app-level token and opens the returned URL with the global `WebSocket`, stable since Node 22.4 ([Node globals](https://nodejs.org/api/globals.html#class-websocket)). It acknowledges each envelope by `envelope_id` at once, and buttons arrive over the same socket ([Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode)). Interactions need an answer within 3 seconds ([interactivity](https://docs.slack.dev/interactivity/handling-user-interaction)), so the work runs after the acknowledgement.

1. An `app_mention` or direct message makes the adapter post "Working" in the thread and stream `POST /v1/runs` with the header. A reply in a thread with an earlier run sends `continue`.
2. Progress edits that message with `chat.update`, which is Tier 3 at 50 or more calls a minute per workspace ([chat.update](https://docs.slack.dev/reference/methods/chat.update), [rate limits](https://docs.slack.dev/apis/web-api/rate-limits)). Four runs editing every 5 seconds make 48 calls a minute. A 429 is honoured through `Retry-After`.
3. The answer goes out with `chat.postMessage`, `unfurl_links: false` and `unfurl_media: false` ([chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage)), so Slack never fetches a URL the agent wrote to carry data out. Escaping `&`, `<` and `>` turns `<!channel>` and forged links into text ([formatting](https://docs.slack.dev/messaging/formatting-message-text)). Answers over 4,000 characters are split.
4. `needs_access` becomes a Block Kit message with `access()` text from `src/ui.ts` and Allow and Deny buttons carrying the run ID. On `block_actions` the adapter compares `user.id` with the requester ([payload](https://docs.slack.dev/reference/interaction-payloads/block_actions-payload)) and calls approve with that user's header, and the server's principal check catches any mistake. Deny only edits the message.

### Threats it still leaves

The adapter can approve for any mapped user, so a Slack approval is only as strong as the adapter and the user's Slack account. Answers sit in Slack's storage, and people can still click links. `team.id` is null for org-wide installs ([payload](https://docs.slack.dev/reference/interaction-payloads/block_actions-payload)), so the Enterprise Grid mapping key needs another form **(unverified)**.

### Test plan

The adapter turns an envelope into calls through a pure function, so unit tests need no Slack. They check that an unmapped user makes no API call, that only the requester's click approves, that edits are throttled and that escaping and unfurl flags are set. In `test/docker.test.ts`, "an adapter acts only for mapped users" checks that a mapped header runs as `alice`, that an unmapped header and a missing header get 403, and that approving with another user's header gets 404.

### Open questions

Should the thread to run map survive a restart in SQLite? What should happen when an answer holds private data and the channel is shared?

### Rough effort

About 3 days against fakes, plus a day with a real workspace.
