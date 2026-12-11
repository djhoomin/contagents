#!/bin/sh
# Runs a throwaway Keycloak with a "contagents" realm for trying OIDC sign-in locally.
# The test user alice is in the analysts group, and her password is in scripts/keycloak/realm.json.
# MCP clients sign in through a published client ID document (Claude, Antigravity, VS Code, Codex) or Dynamic Client Registration (Grok Build, Copilot CLI), and their tokens name the MCP address as audience.
# Set CONTAGENTS_URL to the server's public address when it has one, such as https://contagents.example.com, and KEYCLOAK_URL to Keycloak's.
# Access tokens last Keycloak's default of 5 minutes, so the dashboard renews them well inside the 30 minute session idle time.
# Stop it with: docker rm -f contagents-keycloak
set -e
cd "$(dirname "$0")"
KC=${KEYCLOAK_URL:-http://localhost:18080}
URL=${CONTAGENTS_URL:-http://127.0.0.1:8790}
MCP=$URL/mcp
PASSWORD=$(openssl rand -hex 12)
docker rm -f contagents-keycloak >/dev/null 2>&1 || true
docker run -d --name contagents-keycloak -p 127.0.0.1:18080:8080 \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD="$PASSWORD" \
  -v "$PWD/keycloak:/opt/keycloak/data/import:ro" \
  -v "$PWD/keycloak/themes/contagents:/opt/keycloak/themes/contagents:ro" \
  -v "$PWD/../web/fonts:/opt/keycloak/themes/contagents/login/resources/fonts:ro" \
  quay.io/keycloak/keycloak:26.8.2 start-dev --import-realm --hostname="$KC" --features=cimd,resource-indicators >/dev/null
printf 'Waiting for Keycloak'
until curl -fs http://127.0.0.1:18080/realms/contagents/.well-known/openid-configuration >/dev/null; do printf .; sleep 2; done

# The realm import cannot add a default client scope without replacing the built-in ones, so the MCP settings go through the admin API.
TOKEN=$(curl -fs -d grant_type=password -d client_id=admin-cli -d username=admin --data-urlencode "password=$PASSWORD" \
  http://127.0.0.1:18080/realms/master/protocol/openid-connect/token | sed 's/.*"access_token":"\([^"]*\)".*/\1/')
api() { method=$1 path=$2; shift 2; curl -fsS -X "$method" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' "http://127.0.0.1:18080/admin/realms/contagents$path" "$@"; }
# Register the MCP endpoint as a bearer-only resource server so RFC 8707 resource indicators and audience mappers can target it.
api POST /clients -d '{"clientId":"'"$MCP"'","name":"Contagents MCP","protocol":"openid-connect","bearerOnly":true,"publicClient":false,"standardFlowEnabled":false,"directAccessGrantsEnabled":false}'
# Clients that register themselves (CIMD or DCR) put the groups claim and MCP audience in their access tokens through this default scope.
api POST /client-scopes -d '{"name":"contagents-groups","protocol":"openid-connect","attributes":{"include.in.token.scope":"false"},
  "protocolMappers":[
    {"name":"groups","protocol":"openid-connect","protocolMapper":"oidc-group-membership-mapper","config":{"full.path":"false","access.token.claim":"true","claim.name":"groups"}},
    {"name":"mcp-audience","protocol":"openid-connect","protocolMapper":"oidc-audience-mapper","config":{"included.client.audience":"'"$MCP"'","id.token.claim":"false","access.token.claim":"true"}}
  ]}'
# The dashboard signs in at the local address and at the public one.
CLIENT=$(api GET '/clients?clientId=contagents' | sed 's/^\[{"id":"\([^"]*\)".*/\1/')
api PUT "/clients/$CLIENT" -d '{"redirectUris":["http://127.0.0.1:8790/v1/login/callback","'"$URL"'/v1/login/callback"]}'
SCOPE=$(api GET /client-scopes | tr '{' '\n' | grep '"name":"contagents-groups"' | sed 's/.*"id":"\([^"]*\)".*/\1/')
api PUT "/default-default-client-scopes/$SCOPE"
# Allow anonymous Dynamic Client Registration for loopback and known MCP client callback domains, with the scopes MCP clients request.
POLICIES=$(api GET '/components?type=org.keycloak.services.clientregistration.policy.ClientRegistrationPolicy')
TRUSTED=$(printf '%s' "$POLICIES" | node -e 'const c = JSON.parse(require("fs").readFileSync(0,"utf8")).find(x => x.providerId === "trusted-hosts" && x.subType === "anonymous"); c.config = {"trusted-hosts":["localhost","127.0.0.1","antigravity.google","antigravity.google.com","www.cursor.com","cursor.com","vscode.dev","github.com","chatgpt.com","openai.com","claude.ai"],"host-sending-registration-request-must-match":["false"],"client-uris-must-match":["true"]}; process.stdout.write(c.id + "\n" + JSON.stringify(c));')
api PUT "/components/$(printf '%s' "$TRUSTED" | head -n1)" -d "$(printf '%s' "$TRUSTED" | tail -n +2)"
SCOPES=$(printf '%s' "$POLICIES" | node -e 'const c = JSON.parse(require("fs").readFileSync(0,"utf8")).find(x => x.providerId === "allowed-client-templates" && x.subType === "anonymous"); c.config = {"allow-default-scopes":["true"],"allowed-client-scopes":["openid","profile","email","offline_access","contagents-groups"]}; process.stdout.write(c.id + "\n" + JSON.stringify(c));')
api PUT "/components/$(printf '%s' "$SCOPES" | head -n1)" -d "$(printf '%s' "$SCOPES" | tail -n +2)"
# Client ID documents from known MCP clients are accepted, and only for the MCP address. Some clients redirect to http loopback addresses,
# VS Code loads its logo from code.visualstudio.com, and Claude Desktop lists a grant meant for confidential clients.
CIMD_CLIENTS='"claude.ai","antigravity.google","vscode.dev","github.com","chatgpt.com","openai.com"'
api PUT /client-policies/profiles -d '{"profiles":[{"name":"mcp-clients","executors":[{"executor":"client-id-metadata-document","configuration":{
  "cimd-allow-permitted-domains":['"$CIMD_CLIENTS"',"code.visualstudio.com","localhost","127.0.0.1"],"cimd-allow-http-scheme":true,"accept-public-client-with-confidential-client-only-grant":true,"cimd-resource-indicator-allow-list":["'"$MCP"'"]}}]}]}'
api PUT /client-policies/policies -d '{"policies":[{"name":"mcp-clients","enabled":true,"conditions":[{"condition":"client-id-uri","configuration":{
  "client-id-uri-scheme":["https"],"client-id-uri-allow-permitted-domains":['"$CIMD_CLIENTS"']}}],"profiles":["mcp-clients"]}]}'
echo " ready at $KC/realms/contagents for Contagents at $URL"
