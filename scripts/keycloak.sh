#!/bin/sh
# Runs a throwaway Keycloak with a "contagents" realm for trying OIDC sign-in locally.
# The test user alice is in the analysts group, and her password is in scripts/keycloak/realm.json.
# Stop it with: docker rm -f contagents-keycloak
set -e
cd "$(dirname "$0")"
docker rm -f contagents-keycloak >/dev/null 2>&1 || true
docker run -d --name contagents-keycloak -p 127.0.0.1:18080:8080 \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD="$(openssl rand -hex 12)" \
  -v "$PWD/keycloak:/opt/keycloak/data/import:ro" \
  -v "$PWD/keycloak/themes/contagents:/opt/keycloak/themes/contagents:ro" \
  -v "$PWD/../web/fonts:/opt/keycloak/themes/contagents/login/resources/fonts:ro" \
  quay.io/keycloak/keycloak:26.4.0 start-dev --import-realm --hostname=http://localhost:18080 >/dev/null
printf 'Waiting for Keycloak'
until curl -fs http://localhost:18080/realms/contagents/.well-known/openid-configuration >/dev/null; do printf .; sleep 2; done
echo ' ready at http://localhost:18080/realms/contagents'
