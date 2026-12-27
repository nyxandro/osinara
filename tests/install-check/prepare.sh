#!/bin/bash
# Builds the program of this checkout and starts a fresh server next to a fake outside world.
# Images are those of the latest published release; the graph, Traefik files and the installer are ours.
# Usage: prepare.sh WORK_DIR   Requires: docker, gh, jq, node, openssl, installed npm packages.
set -euo pipefail

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly REPO="$(cd "${HERE}/../.." && pwd)"
readonly WORK="${1:?WORK_DIR is required}"
readonly NETWORK=osinara-install-check SUBNET=10.231.77.0/24
readonly WORLD_IP=10.231.77.10 ACME_IP=10.231.77.11 DNS_IP=10.231.77.12 SERVER_IP=10.231.77.20
# Any public address: the test server never leaves the network above, and only its name is made of it.
readonly PUBLIC_IP=45.77.77.77
readonly ACME_IMAGE=ghcr.io/letsencrypt/pebble@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef
readonly DNS_IMAGE=ghcr.io/letsencrypt/pebble-challtestsrv@sha256:0152c8cb506e2ecba2900ed47d23932e27e3e6575a7d2c8ef93c7719ee3dea4c
readonly FAKED_HOSTS=(github.com api.telegram.org openrouter.ai api.ipify.org checkip.amazonaws.com ipv4.icanhazip.com)

mkdir -p "$WORK/world"
cd "$WORK/world"
cp "$HERE/world.mjs" .

# One throwaway authority signs every faked host.
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout ca.key -out ca.pem -subj "/CN=install check CA" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout world.key -out world.csr -subj "/CN=world" 2>/dev/null
printf 'subjectAltName=DNS:pebble%s\n' "$(printf ',DNS:%s' "${FAKED_HOSTS[@]}")" > names
openssl x509 -req -in world.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile names -out world.pem 2>/dev/null
chmod 0644 world.key
curl -fsS --retry 3 'https://openrouter.ai/api/v1/models?sort=top-weekly' -o models.json

# The release under test: a version nobody has published, so nothing real can be mistaken for it.
readonly VERSION="$(node -p "const [a,b]=require('${REPO}/package.json').version.split('.');\`\${a}.\${Number(b)+1000}.0\`")"
gh release download --repo nyxandro/osinara --pattern osinara-deployment.json --dir "$WORK" --clobber
jq --arg version "$VERSION" '.version = $version' "$WORK/osinara-deployment.json" > "$WORK/osinara-deployment.checked.json"
# Traefik asks the test authority instead of Let's Encrypt; nothing else of its configuration changes. The
# bundle script takes these files from its own repository, so it runs from a copy that has them replaced.
readonly COPY="$WORK/repository"
mkdir -p "$COPY/scripts/provider-installer" "$COPY/infra"
cp "$REPO/scripts/provider-installer/build-installation-bundle.sh" "$COPY/scripts/provider-installer/"
cp -r "$REPO/infra/traefik" "$COPY/infra/"
readonly TRAEFIK="$COPY/infra/traefik/compose.yaml"
sed -i \
  -e "s|^\( *\)- --certificatesresolvers.letsencrypt.acme.tlschallenge=true|&\n\1- --certificatesresolvers.letsencrypt.acme.caserver=https://${ACME_IP}:14000/dir\n\1- --certificatesresolvers.letsencrypt.acme.cacertificates=/check-ca.pem\n\1- --certificatesresolvers.letsencrypt.acme.caservername=pebble|" \
  -e 's|^\( *\)- traefik-data:/data|&\n\1- /root/ca.pem:/check-ca.pem:ro|' "$TRAEFIK"
grep -q 'acme.caserver=' "$TRAEFIK"
grep -q '/check-ca.pem:ro' "$TRAEFIK"
bash "$COPY/scripts/provider-installer/build-installation-bundle.sh" \
  "$WORK/world/osinara-installation.tar.gz" "$WORK/osinara-deployment.checked.json" "$REPO/compose.production.yaml"
bash "$REPO/scripts/provider-installer/build-provider-installer-cli.sh" \
  "$WORK/world/osinara-linux-x64" "$VERSION" "$(sha256sum osinara-installation.tar.gz | cut -d ' ' -f1)"
sha256sum osinara-linux-x64 > osinara-linux-x64.sha256
bash "$REPO/scripts/provider-installer/build-bootstrap.sh" \
  "$WORK/world/install.sh" "$VERSION" "$(cut -d ' ' -f1 osinara-linux-x64.sha256)"
printf '%s\n' '{"pebble":{"listenAddress":"0.0.0.0:14000","managementListenAddress":"0.0.0.0:15000","certificate":"/world/world.pem","privateKey":"/world/world.key","httpPort":80,"tlsPort":443,"ocspResponderURL":"","externalAccountBindingRequired":false}}' > pebble.json

docker network create --subnet "$SUBNET" "$NETWORK" >/dev/null
docker run --detach --name check-world --network "$NETWORK" --ip "$WORLD_IP" $(printf -- '--network-alias %s ' "${FAKED_HOSTS[@]}") \
  --volume "$PWD:/world:ro" --workdir /world --env PUBLIC_IP="$PUBLIC_IP" --env SERVER_IP="$SERVER_IP" \
  node:24-bookworm-slim node world.mjs >/dev/null
docker run --detach --name check-dns --network "$NETWORK" --ip "$DNS_IP" "$DNS_IMAGE" -defaultIPv4 "$SERVER_IP" -defaultIPv6 "" >/dev/null
docker run --detach --name check-acme --network "$NETWORK" --ip "$ACME_IP" --env PEBBLE_VA_NOSLEEP=1 \
  --volume "$PWD:/world:ro" "$ACME_IMAGE" -config /world/pebble.json -dnsserver "${DNS_IP}:8053" >/dev/null

docker build --quiet --tag osinara-install-check-server "$HERE" >/dev/null
docker run --detach --name check-server --network "$NETWORK" --ip "$SERVER_IP" --privileged --cgroupns=private \
  --tmpfs /run --tmpfs /tmp:exec --volume check-docker:/var/lib/docker --volume check-containerd:/var/lib/containerd \
  osinara-install-check-server >/dev/null
curl -fsS --insecure --retry 10 --retry-all-errors --retry-delay 1 "https://${ACME_IP}:15000/roots/0" -o "$WORK/acme-root.pem"
cat ca.pem "$WORK/acme-root.pem" > "$WORK/trust.pem"
docker cp --quiet ca.pem check-server:/root/ca.pem
docker cp --quiet ca.pem check-server:/usr/local/share/ca-certificates/install-check.crt
docker cp --quiet "$WORK/trust.pem" check-server:/etc/install-check-trust.pem
# While systemd still boots, it replaces /tmp under the feet of the certificate tool.
docker exec check-server systemctl is-system-running --wait >/dev/null
docker exec check-server sh -ec 'update-ca-certificates
  curl -fsS -o /dev/null https://github.com
  # sudo hides the variable from the program unless it is told to keep it.
  echo "Defaults env_keep += NODE_EXTRA_CA_CERTS" >> /etc/sudoers.d/person'
