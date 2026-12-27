# Production deployment

## Architecture

GitHub-hosted CI runs the complete `compose.test.yaml` suite for pull requests and pushes to
`develop` or `main`, and beside it the memory retrieval evals with the production embedding model
(`compose.memory-retrieval-eval.yaml`); a release waits for both. A push to `main` first runs the
`Tested tree` job (`scripts/ci/tested-tree-reuse.sh`, #577): a release PR merges `develop` into `main`, and
while `main` is an ancestor of `develop` the merge commit carries exactly the tree of `develop`'s head. If a
parent with that same tree has a successful push run of this workflow in this repository in which both
suites succeeded, the release starts at once and the run shows a notice with that run's link; any other
case — another tree, a suite skipped or failed, that `develop` run still going, a GitHub API failure (shown
as a warning) — runs both suites as before. A manual dispatch always runs them. A successful `main` run requires a new stable version in `package.json`,
builds five container-only images, publishes immutable tags to GHCR, records image and file artifact attestations,
and prepares `vVERSION` as a draft. The workflow sets the OCI labels (source, version, revision) on the
finished images, and `npm ci` installs from copies of `package.json` and `package-lock.json` with `version`
blanked (stage `package-manifests`): no release-specific value reaches a build step, so unchanged layers —
`node_modules` until a dependency changes, the sandbox's system packages — come from the build cache with
their digests, and a host pulls only the layers that changed (#577). CI uploads and byte-verifies every asset before publishing the
draft as the latest release. A failed rerun may resume only a draft whose tag still resolves to the
same commit; a published release or unrelated tag requires a package version bump.
Every version must also provide a detailed user-facing changelog at `docs/releases/vVERSION.md`;
the release job fails before image publication when that file is absent or empty and uses it as the
exact GitHub Release description instead of an opaque generated commit list.
Repository-level immutable releases are mandatory; both the application checker and server reject
published releases whose API metadata does not report `immutable: true`.

- `osinara-deployment.json` contains schema version 1, commit SHA, release version, the SHA-256 of
the exact Compose bytes, and exactly five `ghcr.io/nyxandro/...@sha256:...` references: `app`,
`edge`, `sandboxEgressProxy`, `sandboxRunner` and `sandboxRuntime`. The application, the installer
and the controller refuse any other image key;
- `compose.production.yaml` contains no build context or application source bind mount.

The app image runs the bundled agent `.runtime/agent/main.js`. It also contains the authored
`agent/` tree: the agent reads `agent/instructions.md` from it, and the operator's manual `tsx`
commands after a release run from it. The server receives no checkout: the source is confined to the
immutable app image selected by digest.

GitHub Actions uses only the repository `GITHUB_TOKEN`. The workflow grants package, release,
OIDC, and attestation writes only to the release job. This follows GitHub's current guidance for
[automatic token permissions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/automatic-token-authentication),
[publishing to GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry),
and [container attestations](https://docs.github.com/en/actions/how-tos/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds).

The standalone CLI, installation bundle, `install.sh`, and CLI checksum sidecar are each attested
with `subject-path`. `install.sh` is rendered from `scripts/provider-installer/bootstrap.sh` by
`build-bootstrap.sh` after the CLI is built: it carries the release version and the CLI's SHA-256, and
the CLI carries the SHA-256 of the installation bundle. Verifying the script therefore covers everything
it downloads:

```bash
curl -fsSLO https://github.com/nyxandro/osinara/releases/latest/download/install.sh
gh attestation verify install.sh -R nyxandro/osinara
bash install.sh
```

The server does not clone the repository and never builds an image. The root-owned systemd timer
runs `/opt/osinara/bin/production-deploy.sh` once per minute. The script takes an exclusive lock,
claims one approved PostgreSQL proposal after rechecking the current owner, and verifies the public
release. Before applying any release rule it makes sure it is the controller that release carries
(see "Self-updating controller"). It then checks the Compose hash, fixed service/image/mount policy,
and digest names, pulls before stopping, backs up existing durable state, starts the released
Compose graph without build, and checks `http://127.0.0.1:8082/v1/health`.

If GitHub loses the canonical `main` push event during an Actions outage, an operator may dispatch
the same `CI and release` workflow manually with `gh workflow run "CI and release" --ref main`.
The manual path still runs the production-equivalent test job first and publishes only from the
current canonical `main` ref; it does not permit a branch build or bypass release validation.

Each non-initial deployment retains the previous restore point until the new set is complete: the
PostgreSQL dump and the Google keys archive checksum-verified, the sandboxes' folders copied. Only then
does it remove older rolling copies and the historical initial migration backup, keeping the three most
recent verified release backups. One copy alone is no restore point for damage noticed a day or two late:
by then the only copy holds it too. Checksum paths are relative and remain valid after the atomic
directory rename. Capacity preflight must fit both the existing and new copies, counting every byte of
the volumes as if nothing were shared; insufficient space never triggers early deletion.

A set made since #577 holds `postgres.dump`, `osinara-production-google-workspace-credentials.tar.gz`,
`SHA256SUMS` (over those two files) and two folders, `osinara-production-tool-environments/` and
`osinara-production-workspace-data/`. Sets made before it hold `.tar.gz` archives of those two volumes
instead; they leave the rotation after three deployments. A file unchanged since the previous set is a
hard link to it: the sets share those bytes, so a set takes the space of its changed files only, and
removing an old set frees only what no other set holds. Never edit a file inside a set, nor its mode,
owner or time (`chmod`, `chown`, `touch`) — the change would reach every set sharing it; rsync writes a
changed file as a new file, so a deployment never does. A set leaving the rotation is only renamed to
`.retired.<set>` while the bot is stopped; its files are deleted at the lowest priority once the new
release answers, or at the start of the next run if this one ended earlier or the deletion failed
(`DEPLOY_BACKUP_PRUNE_DEFERRED`; the update itself stays successful).
After a successful health
check and terminal success record it removes local first-party Osinara image references older than
the current and previous release; this never prunes non-Osinara projects on the same server.

`compose.production.yaml` uses the stable project name `osinara-production`, explicit volume and
network names, a one-shot migration gate, and a loopback-only edge port. Only sandbox-runner owns
the Docker socket. The agent has no Docker socket and reaches the runner only over the internal
control network. Every service uses bounded Docker `json-file` logging (`20m` by `5` files), and
the deployment validator rejects releases that remove this bound.

The sandbox egress proxy also serves the API key gateway on port 3129. It is never published; it
listens on every network of the proxy but serves a grant only to a request that arrives on that
grant's own sandbox network. It reads encrypted key values from the `network-access` volume and
decrypts them with `SANDBOX_API_KEY_ENCRYPTION_KEY`, the key the agent encrypts them with, then
reports each use to the agent's internal route `/v1/sandbox-api-key-usage` over the app network. That
key is the only application secret the proxy holds: `INTEGRATION_TOKEN_ENCRYPTION_KEY`, which protects
the Google tokens, stays with the agent. Without `SANDBOX_API_KEY_ENCRYPTION_KEY` the gateway refuses
every request with `AGENT_SANDBOX_API_KEY_GATEWAY_UNAVAILABLE` while all other sandbox egress keeps
working, and the agent refuses to request a key with `AGENT_API_KEY_STORAGE_UNCONFIGURED`. Replacing
the key makes every stored value unreadable: the owner then sends each key again.

Fresh installation additionally creates `osinara-production-edge-frontend`. Only the application
`edge` service and the TLS proxy join this frontend network. The proxy never joins
`osinara-production-app-network`, so TLS termination cannot directly address PostgreSQL, the agent,
embedding, workers, or sandbox egress services.

## TLS proxy

Since v0.24.0 the only TLS proxy shipped by Osinara is Traefik, defined once in `infra/traefik/`
(`compose.yaml` and `dynamic/osinara.yaml`). How HTTPS is published follows from the server: with ports
80 and 443 free the installer runs its own Traefik, with either taken it names the program that holds it
and offers to work through the existing proxy. The mode is recorded in `/opt/osinara/tls/.env` as
`OSINARA_TLS_MODE`; `osinara status`, `doctor`, `logs`, and `restart` read that line and refuse a file
without it.

| Mode | What the installer does | How it proves HTTPS |
| --- | --- | --- |
| `managed` | Writes `/opt/osinara/tls/compose.yaml` (Traefik 3, project `osinara-tls`) and starts it with `edge` alone, before the other images are downloaded. | A trusted certificate for the address: to issue it, Let's Encrypt connected from the internet to port 443 of this server (`tlschallenge`). |
| `external` | Writes no Compose file and starts no proxy. The operator's existing proxy must publish `https://HOSTNAME` itself. | Briefly answers `127.0.0.1:8082/v1/health` with a random token and requests `https://HOSTNAME/v1/health`: the token proves a host-level proxy forwards end to end; `502`/`503`/`504` is accepted from a containerized proxy whose upstream `edge` does not exist yet; any other answer is `OSINARA_INSTALL_EXTERNAL_PROXY_MISROUTED`, no answer `OSINARA_INSTALL_EXTERNAL_PROXY_UNREACHABLE`. Once `edge` runs, `https://HOSTNAME/` must reach it: a gateway error stops here with the `docker network connect` command, before the big download. A proxy with its own health check on `/v1/health` answers `503` until the assistant runs; the person can say it is right and go on. Both show ready nginx and Caddy settings and can be checked again on the spot. |

The address is one of three kinds:

| Kind | `OSINARA_HOSTNAME` | Certificate | Limits |
| --- | --- | --- | --- |
| `domain` | The person's own name. Its A record must point to this server, a foreign AAAA record must go: Let's Encrypt prefers IPv6. | Let's Encrypt | None. |
| `sslip` | `1-2-3-4.sslip.io` | Let's Encrypt | All users of sslip.io share one certificate limit, and it ran out several times in 2026. |
| `ip` | `1.2.3.4`, `managed` mode only | Our own, 10 years, uploaded to Telegram with `setWebhook` | Google refuses a raw IP as an OAuth redirect, so Google Workspace cannot be connected; a browser shows a warning. |

Without a domain the installer takes `sslip` and moves to `ip` by itself only when Let's Encrypt refuses
for the shared limit; the step is shown and logged. Traefik asks for a certificate once and never repeats
a refused first request, so "try again" restarts it, and the reason of a refusal is read from its log
(`urn:ietf:params:acme:error:…`): a closed port 443, a wrong DNS record, a limit with its end.

Files under `/opt/osinara/tls/` (all `root:root`):

| Path | Mode | Purpose |
| --- | --- | --- |
| `.env` | `0600` | `OSINARA_HOSTNAME=…` and `OSINARA_TLS_MODE=managed` or `OSINARA_TLS_MODE=external`. |
| `compose.yaml` | `0644` | Traefik project; present only in `managed` mode. |
| `dynamic/` | `0750` | Traefik file-provider directory, watched for changes. |
| `dynamic/osinara.yaml` | `0644` | Osinara router: `Host(HOSTNAME)` → `http://edge:80` without a health check: with one server behind the proxy a single slow answer would take that server away for a whole interval, and Telegram would get `503` (#647). The installer substitutes the real hostname, so the file needs no environment. For a bare IP it names our certificate as the default one instead of the Let's Encrypt resolver. Written in both modes; in `external` mode it is a reference for the operator's own proxy configuration. |
| `dynamic/osinara-ip-certificate.pem`, `dynamic/osinara-ip-key.pem` | `0644`, `0600` | Our certificate and its key; present only for an address of the `ip` kind. Telegram holds a copy of the certificate, so replacing it needs a new `setWebhook` with the file. |

**Sharing the managed Traefik with other projects on the same host.** Add one file per project to
`/opt/osinara/tls/dynamic/` (for example `yana.yaml`) with its own routers, services, and middlewares.
Traefik picks the file up without a restart. Never edit `osinara.yaml`: a future reinstall rewrites it.
Certificates for every hostname are issued by the same `letsencrypt` resolver.

**Publishing Osinara through an external proxy.** Configure the proxy before running the installer.
A proxy running on the host itself (or a container with `network_mode: host`) forwards
`https://HOSTNAME` to `http://127.0.0.1:8082`, the loopback-only edge port. A containerized proxy
instead joins `osinara-production-edge-frontend`, which appears with the first start of `edge`; the installer
stops there and names the command (`docker network connect osinara-production-edge-frontend PROXY`) and forwards to `http://edge:80`.
`dynamic/osinara.yaml` is only a reference for that configuration, not a drop-in file: it uses
the entrypoint name `websecure`, the certificate resolver name `letsencrypt`, and the Docker DNS name
`edge`, and `/opt/osinara/tls` is readable by root only. (The repository copy in `infra/traefik/dynamic/`
keeps the `{{ env "OSINARA_HOSTNAME" }}` template for hosts that run Traefik with that variable.) Never bind-mount `/opt/osinara/tls/dynamic` into a foreign proxy before installation: Docker
would create `/opt/osinara`, and the installer would stop at files it did not write.

**Hosts installed before v0.24.0 (optional).** Such hosts run Traefik from a single
`/opt/osinara/tls/traefik-dynamic.yaml` and their `tls/.env` lacks `OSINARA_TLS_MODE`. Nothing in the
release touches that proxy: the deploy controller manages only `osinara-production`, and hosts set up
by the root-owned deploy controller alone have no `osinara` CLI. Switching to the directory layout is worthwhile only
when another project is added to the same Traefik or to keep the host aligned with this document.
As root, one time:

```bash
# the server has no repository checkout: take the files from the release asset osinara-installation.tar.gz
tar -xzf osinara-installation.tar.gz -C /tmp installation/traefik-compose.yaml installation/traefik-osinara.yaml
install -d -m 0750 -o root -g root /opt/osinara/tls/dynamic
install -m 0644 -o root -g root /tmp/installation/traefik-osinara.yaml /opt/osinara/tls/dynamic/osinara.yaml
# move every other project's routers/services/middlewares from traefik-dynamic.yaml into dynamic/<project>.yaml
install -m 0644 -o root -g root /tmp/installation/traefik-compose.yaml /opt/osinara/tls/compose.yaml
sed -i -e '$a\' /opt/osinara/tls/.env                       # guarantee a trailing newline first
grep -q '^OSINARA_TLS_MODE=' /opt/osinara/tls/.env || printf 'OSINARA_TLS_MODE=managed\n' >> /opt/osinara/tls/.env
chmod 0600 /opt/osinara/tls/.env
docker compose --env-file /opt/osinara/tls/.env --file /opt/osinara/tls/compose.yaml up -d --wait
curl --fail https://HOSTNAME/v1/health && rm /opt/osinara/tls/traefik-dynamic.yaml*
```

The `osinara-tls-traefik-data` volume (ACME storage) is preserved by that restart; certificates are
not reissued.

## External monitoring

Since v0.25.0 the application publishes two signals for an external observer, and neither is part
of the deployment contract.

`AGENT_SCHEDULE_TICK` is written to the log after every completed cycle of the four periodic
dispatchers. A stopped scheduler raises no error of its own, so the absence of this line is the
only evidence that reminders, scheduled scenarios, memory review or update checks stopped running.

Migration `103_monitoring_views.sql` creates the aggregate-only `monitoring_*` views and the
`osinara_metrics` role, granted SELECT on each of them explicitly and on nothing else. A blanket
grant on the schema was avoided because it would also cover every table added later. The views execute with the
owner's privileges, so the role sees counts and ages while every base table stays closed to it;
`agent/lib/monitoring-views-migration.integration.test.ts` verifies both directions. The role is
created `NOLOGIN`: after the release the operator grants it a password once, as described in
`infra/monitoring/README.md`.

Roles live in the cluster, not in the database, so `pg_dump` does not carry `osinara_metrics` with
it. Restoring the application database into a fresh cluster therefore leaves every
`GRANT … TO osinara_metrics` in the dump failing, and the migration is already recorded in
`schema_migrations`, so the runner will never recreate the role. Create it before the restore:

```bash
psql -c "CREATE ROLE osinara_metrics NOLOGIN"
```

Monitoring is the only thing affected, and its absence is visible as a silent exporter rather than
an error, which is why the step belongs in the restore procedure rather than in the migration.

The collector that reads these signals runs in its own `monitoring-agent` compose project on the
server. It is not a release artifact: `production-deploy.sh` neither knows about it nor restarts
it, the production Compose graph does not reference it, and removing it changes nothing in the
application. `infra/monitoring/` holds only the three files that describe what Osinara exposes.

## Server files

Every host shares one layout, one deployment controller and one graph: each release directory runs
the released `compose.production.yaml`. On every update the controller checks those bytes against
`composeSha256` in the approved manifest. Hosts differ only in how their first release was started:

- **Hosts set up by `osinara install`** (see "Installer"). It writes the files below, places the
  controller and its units from the release app image, starts the stack, and enables the timer. The
  host is maintained with `osinara status`, `doctor`, `logs`, `restart`, `config` and
  `owner-bootstrap`; `restart` and `config` take the controller's lock and refuse to run while a
  release is being deployed.
- **The production host**, whose first release was started by hand (see "First release"); from then
  on it updates exactly like an installed host.

| Path                                         | Mode   | Purpose                                                          |
| -------------------------------------------- | ------ | ---------------------------------------------------------------- |
| `/opt/osinara/.env`                          | `0600` | Secrets and environment-specific URLs.                           |
| `/opt/osinara/agent-model-providers.json`    | `0644` | Active reviewed provider config mounted into the agent.           |
| `/opt/osinara/releases/vX.Y.Z/`              |        | One release: its Compose graph, manifest, and `release.env`.     |
| `/opt/osinara/current`                       | link   | The running release; the controller switches it after health.   |
| `/opt/osinara/release.env`                   | `0600` | Copy of the current release's image references.                  |
| `/opt/osinara/.install/state.json`           | `0600` | How far `osinara install` got; no secrets. Installed hosts only. |
| `/opt/osinara/bin/production-deploy.sh`      | `0750` | Launcher: the fixed systemd entrypoint.                          |
| `/opt/osinara/bin/controller/vX.Y.Z/`        | `0750` | One controller version: `main.sh`, modules, the jq filter (`0640`). |
| `/opt/osinara/bin/controller/current`        | link   | The controller version the launcher runs.                        |
| `/etc/systemd/system/osinara-deploy.service` | `0644` | One-shot root service with the EnvironmentFile.                  |
| `/etc/systemd/system/osinara-deploy.timer`   | `0644` | Persistent minute poll.                                          |
| `/usr/local/bin/osinara`                     | `0755` | The CLI. Installed hosts only, like the next two.                |
| `/usr/local/lib/osinara/cli-release`         | `0644` | `VERSION SHA256` of that CLI, see "The CLI on an installed host". |
| `/var/log/osinara-install.log`               | `0600` | JSON lines of the installer and of failed commands, secrets redacted. |

`/opt/osinara`, `/opt/osinara/bin`, the controller root, and every controller version directory must
be `root:root 0750`. The launcher accepts only a `current` link that names a version directory and
rejects symlinks or different metadata before it starts `main.sh`; `main.sh` checks its own modules
the same way before sourcing them. The controller creates `/opt/osinara/releases`,
`/opt/osinara/backups`, and the atomic `/opt/osinara/release.env`.

### Installer

One command installs a host and continues an interrupted installation:

```bash
curl -fsSL https://github.com/nyxandro/osinara/releases/latest/download/install.sh | bash
```

`install.sh` runs on GNU/Linux x86_64 with glibc and systemd (`osinara-linux-x64` is a glibc Node.js SEA
executable, so musl-based distributions such as Alpine Linux are not supported). Started by a normal
user, it calls `sudo` itself. It downloads the CLI of its own release into `/var/cache/osinara-install`
(root) or `~/.cache/osinara-install`, continues a broken download, also one of a previous run, checks the
SHA-256 it carries, installs the CLI by a rename and starts `osinara install` with `/dev/tty` as input,
because under `curl | bash` standard input is the script. A CLI that is already right is not downloaded
again, and a newer one is kept.

`osinara install` checks the server before the first question and lists everything it found at once:
rights, processor architecture, memory (4 GB recommended; two cores are comfortable, one gives a remark), disk, ports, network,
Docker (Engine 24 and Compose 2.17 or newer; snap Docker and podman are refused by name). With consent it
installs Docker and missing tools with apt on Ubuntu 22.04, 24.04, 26.04 and Debian 12, 13, from
`download.docker.com` or, when that does not answer, from the Yandex mirror of the same signed packages.
An existing Docker is never upgraded, restarted or reconfigured: other containers may live there.

The state file `/opt/osinara/.install/state.json` records one of three phases, forward only:

| Phase | Meaning | Repeated `osinara install` |
| --- | --- | --- |
| `staged` | The whole `/opt/osinara` tree appeared by one rename. The database does not exist yet. | Continues. |
| `data-started` | Written before the first start of the application: the database may exist. | Continues with the same `.env`: `POSTGRES_PASSWORD` counts only when the database is created. |
| `done` | Finished; the file stays for good. | Changes nothing and says that Osinara is installed. |

Everything else — images, containers, the certificate, the webhook, the owner — is checked on the server
at each run, so every step can be repeated. `/opt/osinara` without a state file is a host set up by hand: with
an `.env`, backups or containers it is reported as installed and left alone, anything else is refused with the
names of the files. No release before the state file could finish an installation, or even write its files (#647).

"Start over" deletes an unfinished installation with its volumes only after proving that nobody uses it:
the phase is not `done`, there are no backup sets, sandbox containers or files of others, the volumes are
not older than the installation, and the database has no owner. When the database cannot answer, the
deletion is allowed only if the webhook was never registered, because the first owner is created by a
message in Telegram. Any doubt is a refusal (`OSINARA_INSTALL_REMOVAL_*`) and nothing is removed.

An installation is finished when public HTTPS answers, the webhook is registered and the timer runs. The
installer then shows the owner link and waits for the press; if Telegram cannot reach the server, it says
why from `getWebhookInfo`.

`.github/workflows/install-check.yaml` performs the whole installation on a fresh server with systemd, real
Docker and the images of the latest release, and a fake Telegram and model provider (`tests/install-check/`):
typing mistakes, a session lost during the download, the owner's first message, `osinara doctor`, a repeated
command. It runs on pull requests that touch the installer and every Monday, because registries, Docker's
repositories and the lists of models change without a release of ours.

### The CLI on an installed host

Releases do not carry the CLI to the host: the controller's unit sees `/usr` as read-only, and the
approved manifest has no digest for it. Instead `status`, `doctor`, `logs`, `restart`, `config` and
`owner-bootstrap` first compare the version built into the CLI with
`/opt/osinara/current/osinara-deployment.json`. When the CLI is older, it downloads
`osinara-linux-x64` and its `.sha256` from the release of exactly that version, checks it, replaces
`/usr/local/bin/osinara` by a rename and runs the same command with the new program, once. Messages of
this step go to stderr, so `--json` output stays clean. If GitHub cannot be reached, it warns and does the
command with the current program; the reason is in `/var/log/osinara-install.log`.

It never moves back. A CLI newer than its host appears when the install command is repeated there: that replaces
the CLI and leaves the installation as it is.

`/usr/local/lib/osinara/cli-release` lets `install.sh` learn the installed version without starting a file
that may be damaged. The record counts only while its SHA-256 matches the program; without a valid record
the program is replaced.

### Self-updating controller

The controller, its launcher, and the systemd units are part of every release: the app image
carries them in `/app/deploy/controller` and `/app/deploy/systemd`. The app image digest is bound by
the approved manifest, so the controller bytes are bound to the release the owner approved.

After claiming a proposal and validating the public release against the approved manifest, the
running controller pulls the release app image, extracts its controller into a staging directory,
and checks that it is a flat set of modules that parse as shell and include `launcher.sh` and
`main.sh`. Then:

- **Identical to the running controller and launcher** — the deployment continues in the same
  process. Most releases take this path.
- **Different** — the new controller is placed as `bin/controller/vX.Y.Z` (the version of the
  release that brought it) and written to disk. Before anything points at it, it runs as
  `main.sh --preflight` and checks this host with its own rules (root, paths, required commands,
  current release); a refusal removes it and fails the proposal with
  `DEPLOY_CONTROLLER_PREFLIGHT_FAILED`. Otherwise `controller/current` and then the launcher are
  switched by rename, and the process is replaced by the launcher with `--resume PROPOSAL LEASE`.
  The new controller keeps the inherited lock, re-reads the claim by its lease token, downloads and
  validates the release again under its own rules, and deploys it. A resumed controller that still
  differs from the release's copy fails with `DEPLOY_CONTROLLER_UPDATE_LOOP` instead of updating
  again.

`main.sh --preflight` and `launcher --resume PROPOSAL LEASE` are how an older controller starts a
newer one, so every controller version keeps accepting both forms
(`tests/production-release-contract.test.ts` pins them).

Nothing has been stopped at that point: a broken or refusing release controller ends the proposal as
`failed` with the current release still running. The one window left is a resumed controller that
cannot even start or take over the inherited lock; its claim is not recorded, and the next tick
marks it `ambiguous` (`DEPLOY_STALE_LEASE_AMBIGUOUS`) once the 60-minute lease expires. A newer
controller stays installed after a failed release; it has to manage the release it upgrades from,
which is the same requirement the controller always had. After a successful release the controller
keeps the selected version and the newest previous one and removes older ones.

Because the release brings its own controller, a release that changes the exact service, image,
mount, port, logging, dependency, or host-capability allowlist needs no manual step on the host.
The systemd units are installed once and are not replaced by releases; a change to them is an
operator step described in that release's notes.

### Moving a host to the self-updating controller (once)

A host whose controller predates self-update (`/opt/osinara/bin/production-deploy/` with modules
next to the entrypoint) cannot install its successor itself. Before approving the first release
that carries the self-updating controller, as root:

```bash
systemctl stop osinara-deploy.timer
# A running deployment is not stopped by stopping the timer; wait until this prints "inactive".
systemctl is-active osinara-deploy.service
# Take the controller from the release app image the approved manifest names.
APP_IMAGE=ghcr.io/nyxandro/osinara-app@sha256:...   # images.app from osinara-deployment.json
VERSION=X.Y.Z                                      # that release
CONTROLLER="/opt/osinara/bin/controller/v${VERSION}"
docker pull "$APP_IMAGE"
install -d -o root -g root -m 0750 /opt/osinara/bin/controller "$CONTROLLER"
docker run --rm --network none --entrypoint /bin/tar "$APP_IMAGE" -c -C /app/deploy/controller . |
  tar -x --no-same-owner -C "$CONTROLLER"
# tar restores the image's directory mode; the launcher accepts exactly 0750 and 0640.
chmod 0750 "$CONTROLLER"
chmod 0640 "$CONTROLLER"/*
ln -s "v${VERSION}" /opt/osinara/bin/controller/current
install -o root -g root -m 0750 "$CONTROLLER/launcher.sh" /opt/osinara/bin/production-deploy.sh
mv /opt/osinara/bin/production-deploy /opt/osinara/backups/deploy-scripts-before-self-update
stat -c '%U:%G %a %n' /opt/osinara/bin /opt/osinara/bin/controller "$CONTROLLER" "$CONTROLLER"/* \
  /opt/osinara/bin/production-deploy.sh
systemctl start osinara-deploy.timer
```

`stat` must show `root:root` with `750` for the directories and the launcher and `640` for every
file in the version directory. The next minute poll must log `DEPLOY_NO_APPROVED_PROPOSAL`.

The installed tree has to be byte-identical to the controller of the release about to be approved:
the release then deploys without a self-update step. A tree taken from anywhere else would make the
controller try to place its own `v${VERSION}` beside the existing one and fail with
`DEPLOY_CONTROLLER_DIR_EXISTS`, and a version once proposed cannot be proposed again. After this
step every later release updates the controller by itself.

### Memory protection on a shared host

The production host also runs development: the IDE, agent sessions and test runs all live in
`orca-remote-server.service`. At their peaks the kernel reclaimed the bot as readily as the tests,
connections to PostgreSQL missed their five-second window, and three times the database restarted
itself (#253). Two host settings keep the bot's working set in memory. Both are applied with
`systemctl set-property`, which writes a drop-in under `/etc/systemd/system.control/`, takes effect
at once without a restart, and survives a reboot. No release changes them.

```bash
# Development yields first: a soft ceiling (throttles and reclaims, never kills) and a quarter of
# the CPU share of each bot container when both want the processor.
sudo systemctl set-property orca-remote-server.service MemoryHigh=4G CPUWeight=25
# Parent protection for the mem_reservation values in compose.production.yaml (300 + 800 + 1200 MB).
sudo systemctl set-property osinara.slice MemoryLow=2300M
```

Every production service runs with `cgroup_parent: osinara.slice`. Docker creates that top-level
slice with the first container; the setting above may be applied before it exists. The slice is
there because cgroup v2 counts a container's `memory.low` only up to what its parent protects, and
with `memory_recursiveprot` a parent's unclaimed protection is shared among its children by usage.
Left in `system.slice`, the bot would need protection on that slice, and whatever the three
services did not use at the moment would go to development beside them. Inside `osinara.slice` the
surplus stays with the bot's other containers.

Sandbox containers that `sandbox-runner` creates through the Docker API stay in `system.slice` on
purpose. They run untrusted commands under their own hard limit (2 GiB each); inside
`osinara.slice` they would draw its surplus protection away from PostgreSQL, the agent and the
embedding service, the more so the heavier an arbitrary command is.

Keep the slice equal to the sum of the reservations: less cuts every reservation proportionally,
and `tests/compose-runtime.test.ts` fails when the sum and this command disagree. `memory.low` shows only
the configured value; protection actually used shows up as the `low` counter in each container's
`memory.events`, which grows when the kernel had to reclaim protected memory after all.

Two more host settings keep a memory or kernel failure from turning into hours of silence. Both
are files that survive a reboot, and deleting the file undoes them:

```bash
# zswap: swapped pages are compressed in RAM first. Swap is a file on the database's own slow disk,
# and on 05.10 two gigabytes pushed there in 18 minutes left the database without connections (#336).
printf 'zstd\n' | sudo tee /etc/modules-load.d/osinara-zswap.conf
sudo tee /etc/tmpfiles.d/osinara-zswap.conf <<'TMPFILES'
w /sys/module/zswap/parameters/compressor - - - - zstd
w /sys/module/zswap/parameters/max_pool_percent - - - - 20
w /sys/module/zswap/parameters/enabled - - - - Y
TMPFILES
sudo modprobe zstd && sudo systemd-tmpfiles --create /etc/tmpfiles.d/osinara-zswap.conf
# A kernel panic reboots the machine in ten seconds; with the default 0 it hangs until someone
# restarts it from outside, which on 02.10 took nearly four hours (#315).
printf 'kernel.panic = 10\n' | sudo tee /etc/sysctl.d/90-osinara-panic.conf && sudo sysctl -p /etc/sysctl.d/90-osinara-panic.conf
```

The ceiling covers only what runs inside `orca-remote-server.service`. Test stacks such as
`compose.test.yaml` and `docker build` run under Docker's own units in `system.slice`, outside it:
bring test stacks up only for a run and take them down afterwards. The disk scheduler here is
`mq-deadline`, which ignores I/O weights, so there is no I/O counterpart.

`/opt/osinara/.env` must be exactly `root:root 0600`. It contains `MODEL_API_KEY`,
`POSTGRES_PASSWORD`, the required internal application `DATABASE_URL`, the required `OSINARA_SERVER_ADDRESSES`, `GROQ_API_KEY`, the optional `ELEVENLABS_API_KEY`, `KLIPY_API_KEY`, `MODEL_PROXY_URL` and `SANDBOX_EGRESS_UPSTREAM_PROXY_URL`,
`SANDBOX_API_KEY_ENCRYPTION_KEY` (generated by the installer; on an older host add 32 random bytes in
base64 by hand),
Telegram secrets, and environment-specific integration
settings. It must never contain or export any `OSINARA_*_IMAGE` variable or
`SANDBOX_RUNTIME_IMAGE`; those values exist only in a validated per-release `release.env`.

Active model selection uses schema v4 at `/opt/osinara/agent-model-providers.json`: it selects a
protocol-native transport, explicit output and context limits, and a discriminated image-input
capability. A supported vision route requires its own model ID and output limit; an unsupported route
cannot construct a fake vision model.

The context limit drives history compaction: a conversation compacts when its request reaches half
the window (`AGENT_COMPACTION_THRESHOLD`). The system prompt and tool definitions alone take about
35-40 thousand estimated tokens, so a model with a window under about 100 thousand tokens leaves
almost no room under that half: it would compact on nearly every step or fail with
`AGENT_COMPACTION_OUTPUT_TOO_LARGE`, which ends the conversation (the chat's next message starts a new
one). Choose models with a window of at least 128 thousand tokens.

Every provider base URL must use HTTPS: the agent talks to the selected provider directly, or
through a `CONNECT` tunnel when `MODEL_PROXY_URL` is set.

The optional `MODEL_PROXY_URL` (`http://host:port`, no path or credentials) sends the agent's model
calls, and only them, through an HTTP proxy; Telegram, Google and the tools keep their direct routes.
Every request is tunnelled with `CONNECT`, so the proxy sees only the destination host. A malformed
value stops the agent at startup with `AGENT_MODEL_PROXY_URL_INVALID`; when it is set, the agent logs
`AGENT_MODEL_PROXY_ENABLED` once at startup.

Production has used it since 14.11.2026 (#485): TCP connections from this Netherlands host to the
Russian model hub `api.neuraldeep.ru` stopped opening while ping still passed. The host Xray
(`/usr/local/etc/xray/config.json`, the same VLESS nodes as `127.0.0.1:10809`) has a separate inbound
`osinara-model` on port 10810 that routes only `api.neuraldeep.ru` and `api.neuraldeep.tech` on port 443
and blocks everything else; ufw opens 10810 only to Docker networks (`172.16.0.0/12`). The binding is
`MODEL_PROXY_URL=http://172.17.0.1:10810`, the host address on the default Docker bridge.

```bash
# From the agent container: 401 means the hub answered through the proxy and only the key is missing.
docker exec -w /app osinara-production-agent-1 node -e '
const { fetch, ProxyAgent } = require("undici");
fetch("https://api.neuraldeep.ru/v1/models", { dispatcher: new ProxyAgent("http://172.17.0.1:10810") })
  .then((r) => console.log(r.status), (e) => console.log(e.cause?.message ?? e.message))'
```

If the model provider changes, add its API host to the `osinara-model` routing rule before switching;
otherwise every model call is refused by the proxy. The installer's model catalog and smoke check
(`osinara install`, the model configuration controller) still call the provider directly, so on this
host they fail while the direct route is blocked; switch the model by editing
`/opt/osinara/agent-model-providers.json` and restarting the agent instead.

The optional `SANDBOX_EGRESS_UPSTREAM_PROXY_URL` (`http://host:port`, no path or credentials) sends
the sandbox egress proxy's traffic to Russian sites — host names in `.ru` and `.рф` — through an HTTP
proxy: commands and the browser in the sandboxes and the `web_fetch` tool. Every other site, and every
owner-granted address, stays direct. The egress proxy still resolves and checks each destination
itself and opens a `CONNECT` tunnel through the upstream proxy to the checked address, plain HTTP
included: the request then goes through that tunnel as the site expects it, with its own name in
`Host` and a connection of its own. The upstream proxy never decides where a name leads. A malformed
value stops the egress proxy at startup with `AGENT_SANDBOX_EGRESS_UPSTREAM_PROXY_URL_INVALID`; when it
is set, the proxy logs `AGENT_SANDBOX_EGRESS_UPSTREAM_ENABLED` once at startup, and failures on that
route carry `"via": "upstream"`. Xray answers a tunnel with 200 before it dials the destination, so a
site its node cannot reach shows only after the sandbox spoke: the tunnel ends, or stays silent for
15 seconds, before a byte comes back. The proxy then logs `AGENT_SANDBOX_EGRESS_UPSTREAM_FAILED` with
`AGENT_SANDBOX_EGRESS_UPSTREAM_NO_ANSWER` and closes the tunnel without writing anything into it.
Plain HTTP in the same case answers the sandbox with 502 and logs `AGENT_SANDBOX_EGRESS_HTTP_FAILED`
with `"via": "upstream"`; a plain HTTP site gets the same 15 seconds of silence as on the direct route.
When the upstream proxy itself refuses the tunnel, cannot be reached or does not open it within 15
seconds, no site was asked at all: the proxy answers 502 and logs
`AGENT_SANDBOX_EGRESS_UPSTREAM_PROXY_FAILED` for both kinds of request. That code is our own path
broken and stays counted by `OsinaraErrorBurst`; a site that does not open is not an alert (#499).

Production has used it since 15.11.2026 (#489): from this Netherlands host connections to Fivepost
and X5 failed most of the time (14 and 32 of 90 over half an hour), while through the host Xray and
from a Russian server they opened every time. The host Xray has an inbound `osinara-sandbox` on port
10811 that routes every public address through the same node as the model and blocks private
networks. Sniffing must stay off on that inbound: with it Xray would replace the checked address with
the name the sandbox sends in TLS or `Host` and pick the destination again. ufw opens 10811 only to `osinara-production-app-network` (`172.18.0.0/16`), the network of
the egress proxy: the trusted sandbox network has a host address of its own, and a wider rule would let
a sandbox reach Xray past the egress proxy. If that network is ever recreated with another subnet,
update the rule. The binding is `SANDBOX_EGRESS_UPSTREAM_PROXY_URL=http://172.17.0.1:10811`. Ozon
stays closed on any route: it answers plain requests with a bot check that only a real browser passes.

The required `OSINARA_SERVER_ADDRESSES` lists this server's own IPv4 addresses, comma-separated: the
public one and any VPN one, such as Tailscale (#560). They carry the host's own services — Orca's remote
control, the Xray entries, which accept connections from Docker networks — so the agent refuses to grant a
sandbox access to them and the egress proxy refuses them even when a grant lists them. Sites by name are
not affected: through Traefik and the edge they reach only what the internet reaches. The installer
writes the public address it found, the only one it can verify; add a VPN address by hand when the server
joins one (Tailscale: `tailscale ip -4`), and on an older host add the line before approving a release that
needs it. A missing or malformed value stops the agent and the proxy at
startup with `AGENT_SERVER_ADDRESSES_MISSING` or `AGENT_SERVER_ADDRESSES_INVALID`. On this host:
`OSINARA_SERVER_ADDRESSES=45.159.189.111,100.67.170.70`.

Root turns may call the application-owned `send_voice_message` boundary when the current message or
the running scenario explicitly asks for a voice reply. It synthesizes one ElevenLabs `eleven_v4` Ogg Opus note
with the pinned voice, reserves the call in `voice_message_operations` before the billable request,
never retries an ambiguous result, stores the audio in the authorized workspace, and sends it through
the exact-once workspace file delivery as a Telegram voice note. The optional `ELEVENLABS_API_KEY`
only authenticates the calls: without it the tool stays visible and every call fails with
`AGENT_VOICE_MESSAGE_CONFIG_MISSING`, after which the agent answers in text. The pinned voice is an
ElevenLabs library voice, which the API serves only on a paid ElevenLabs plan. External groups
receive the capability only through an owner grant; since v0.73.0 (#480) scenario runs receive it like a
live turn of their chat (an external group's scenario while the group holds the grant), subagents never.
A refusal only the owner can fix (`AGENT_VOICE_MESSAGE_PROVIDER_PAYMENT_REQUIRED` for credits or a paid
plan, `..._ACCESS_DENIED` for the key) also sends the owner one message a day per cause through
`operational_incidents`. The production key may lack the permission to read the subscription
(`missing_permissions` on `GET /v1/user/subscription`): look up the balance in the ElevenLabs account.

Interactive root turns may answer with a GIF through the application-owned `send_gif` boundary, on
request and on the model's own initiative. One call makes one KLIPY search for 18 results with the
content filter of the conversation kind (`high` in a family group, `medium` in a private chat and an
external group), downloads the small animated WebP previews only from `static.klipy.com`, takes the
middle frame of each and shows the vision model numbered sheets of six, at most three sheets. The
chosen MP4 URL goes to Telegram `sendAnimation` unchanged; the backend never stores KLIPY media. The
tool is not replay-safe, so a call interrupted by a restart reaches the model as an unknown outcome
instead of a second GIF. It exists only when the active model config accepts images and
`KLIPY_API_KEY` is set: otherwise neither the tool nor its prompt rules appear anywhere. External
groups get it without a grant; since v0.73.0 scenario runs get it too (only when the scenario asks for
a GIF), subagents never. KLIPY's usage terms
require their written approval for server-side requests and for choosing among results.

Every chat keeps its last 500 000 messages in `telegram_group_messages` (10 000 before 01.11.2026);
older ones are cut by sequence number on each new message. `list_group_history` finds a message
that holds every word of the query in any order, a word also in another Russian form, in the other
alphabet or keyboard layout, or with a small typo in a long word; migration 144 adds the trigram and Russian text-search
indexes it reads through. At the busiest group's pace the limit is about fourteen months, roughly
650 MB with the indexes, and every deployment backup grows by the same amount.

Since 01.11.2026 interactive root turns may also send a place and a poll on their own: `send_location`
calls Telegram `sendVenue` (with a title and an address) or `sendLocation` (a bare point), and
`send_poll` calls `sendPoll` with 2-12 options and Telegram's defaults for anonymity and a single
answer unless the model sets them. Each sends one message as a reply in a group, records it in the
conversation history like a received place or poll, and is not replay-safe: a call interrupted by a
restart reaches the model as an unknown outcome instead of a second message. A refusal is logged as
`AGENT_LOCATION_DELIVERY_FAILED` or `AGENT_POLL_DELIVERY_FAILED` with Telegram's description, for
example a group that does not let the bot send polls; an unconfirmed send as `..._DELIVERY_AMBIGUOUS`.
Every kind of chat gets both without a grant; since v0.73.0 scenario runs get them too (#480),
subagents never.

Since v0.62.0 `send_contact` sends a contact card the same way (`sendContact`, a name and a number from
the conversation, memory or a source the agent read; spaces, brackets and dashes are dropped, a
country code is never added): `AGENT_CONTACT_DELIVERY_FAILED`, `AGENT_CONTACT_DELIVERY_AMBIGUOUS`.

Buttons inside an answer are answers, links, copy buttons or a scenario's read button. Answers stay in the private chat and the
family group (a stored set in `telegram_reply_button_sets`). A read button (`type="read"
schedule="<id>"`, v0.73.0, #480) is pressed by the backend alone: the scenario of the same chat and
person skips its remaining runs until midnight of its timezone (`agent_schedules.skipped_until`,
`skipped_at`, migration 155; audit event `agent_schedule.skipped_for_day`), the buttons become
«✅ Прочитано в HH:MM», and nothing reaches the model; a card of an earlier day or a deleted scenario
says so instead. The dispatcher passes the skipped occurrences without creating runs. A read button
naming a scenario that is not a valid target is logged as `AGENT_REPLY_BUTTON_SKIP_TARGET_INVALID` and
goes out as a plain answer. Buttons written at the end of a widget's caption go under the card as its
keyboard in the same message (set origin and format `widget`). A link (`type="url"`, http or https, never
a `t.me`, `telegram.me` or `telegram.dog` address) and a copy button (`type="copy_text"`, a text of at
most 256 characters that the message itself shows) answer nobody: they go out in every chat, a reminder
included, without a stored set, and stay under the message after its answers are settled. A refused
markup is logged as `AGENT_REPLY_BUTTONS_REFUSED`; a message Telegram refuses with its buttons goes again
without them (`AGENT_REPLY_BUTTONS_REJECTED`).

An answer may carry four of Telegram's own rich tags, and only these: `<tg-time>` (a moment each
reader sees in their own time zone; the model writes ISO 8601 with an offset in `at`, the backend sends
Telegram's `unix`), `<tg-map>` (one point, `lat`, `long`, optional `zoom` 0-24), `<tg-collage>` and
`<tg-slideshow>` (galleries of the answer's photos and videos, never split between messages). Telegram
refuses a whole message over one wrong tag (`RICH_MESSAGE_GEO_INVALID`, `RICH_MESSAGE_DATE_FORMAT_INVALID`),
so such a tag stays text and the pre-delivery answer check, like reminder creation, sends it back to the
model once. Every other `tg-` tag stays inert.

In a private chat a live turn shows "typing" from its start, every four seconds, except while a tool
shows its own status, and Telegram's draft (`sendRichMessageDraft`) with the visible answer while the
model writes it, at most once a second and renewed every 20 s; the draft stops before any message of
the turn goes out. The preview passes the same filter as the answer and never shows reasoning, a
reaction, service lines, button markup or a workspace path. A refused draft or status is logged once
per turn as `AGENT_TELEGRAM_DRAFT_UPDATE_FAILED` (warn, with Telegram's `retryAfterSeconds`; the
presenter then waits that long), a failing listener as `AGENT_MODEL_TEXT_LISTENER_FAILED`; neither fails
the turn. `TELEGRAM_ANSWER_STREAMING_ENABLED` in `agent/config.ts` turns the draft off. On Android a
visible draft keeps a person from sending a message (Telegram bug 62189), which is why it shows only
while text is written. Groups, scheduled runs and wake-ups keep the "typing" of a tool step.

Since v0.62.0 the agent sees a GIF by the middle frame of the file itself, not by the preview Telegram
attaches only to some GIFs. The app image carries its own FFmpeg 9.0.2 build (stage `media-tools`: MP4
with H.264 and GIF in, JPEG out, file descriptors only, no network protocols), run as `nobody` with
only `PATH` in its environment, inside `media-sandbox` (`services/media-sandbox/media-sandbox.c`, a
static helper built in the same stage): no_new_privs and no core dumps, then Landlock leaves the
tool no file but its own program and the system libraries and no TCP, and a seccomp filter refuses
every socket, io_uring, socket ioctls, any process of its own (threads still run) and the namespace,
mount, keyring, bpf, perf and ptrace calls Docker's profile already refuses. A decoder taken over by
a crafted file reads no family's files, reaches none of the container's networks and leaves nothing
running. Its input and output stay usable as already open descriptors. The helper reports its own
failure on descriptor 4, closed before the tool starts, so the tool cannot pass a failure of its own
for the sandbox's. A kernel without Landlock (or a seccomp profile that hides it) makes the helper
refuse to run the tool: `AGENT_MEDIA_TOOL_SANDBOX_UNAVAILABLE`, and the message with the GIF fails
instead of the tool running unrestricted. The sandbox is used whenever the agent runs as root or
with `NODE_ENV=production`; only a development machine runs the tool directly. Migration 148 adds the attachment kind `animation`. Log codes:
`AGENT_MEDIA_TOOL_MISSING` (the binary is absent, for example `npm run dev` on a host without ffmpeg
6.1 or newer), `AGENT_MEDIA_TOOL_FAILED`, `AGENT_MEDIA_TOOL_TIMEOUT`, `AGENT_MEDIA_TOOL_OUTPUT_TOO_LARGE`,
`AGENT_ANIMATION_STILL_FAILED`, `AGENT_ANIMATION_FORMAT_UNSUPPORTED`; without a frame the message still
reaches the agent with a plain note.

Since v0.61.0 each connected Google profile keeps the reminders in a calendar of its own («Осинара —
напоминания», for the family «Осинара — семейные напоминания»), both ways: the minute schedule
`calendar-mirror` of the agent process takes a person's edits from that calendar by sync token and
writes the reminders back. It calls the Calendar API
directly over HTTPS with the access token of the existing Google connection: no new secret or scope.
The `gws` CLI starts a one-shot container per command and stays the model's path only. Every Google
call takes the profile's advisory lock without waiting, so a person's own Google command waits at most
one call behind it. State lives in `calendar_mirror_profiles` and `calendar_mirror_copies` (migration
147); a profile is created with every Google connection and needs no setting. Log codes:
`AGENT_CALENDAR_MIRROR_RECONCILED` (a cycle that changed something), `..._PROVIDER_UNAVAILABLE`
(temporary Google failure, backoff up to an hour), `..._ACCESS_LOST`, `..._CALENDAR_DELETED`,
`..._CALENDAR_REFUSED` (the mirror stops and tells the person once), `..._EVENT_REJECTED`,
`..._RUN_RESTORE_FAILED`, `..._CLEANUP_FAILED`, `..._NOTICE_FAILED`, `..._CYCLE_FAILED`. Google finishes
deleting a calendar over 10-20 minutes and reports all its events as deleted at once: the mirror reads
such a mass deletion as the calendar deleted and deletes no reminder for it.

Since v0.63.0 a reminder named by the clock while the person's timezone is unknown waits instead of
failing (#451). The wait lives in `reminder_timezone_waits` (migration
149) with the clock time the person named; saving the zone through `notification_settings` sets every
wait of that person in the same transaction. `user_notification_settings.timezone_source` says whether
the person named the zone or the agent read it from a clear sign (`timezone_basis`); the agent may set a
zone only where none exists, and a person's correction of an agent-set zone moves their own reminders
created since, keeping the clock time. Until a zone arrives the minute schedule `reminder-dispatch` asks
the person in their private chat at most twice (about three hours later outside 22:00-08:00, and at
09:00 on the reminder's day, both in the family's or the product zone), then ends the wait without a
guessed delivery. Log codes: `AGENT_REMINDER_AWAITING_TIMEZONE`, `..._AWAITING_ACTIVATED`,
`..._AWAITING_MISSED`, `..._AWAITING_EXPIRED` (with `followupPressed`), `..._TIMEZONE_FOLLOWUP_SENT`,
`AGENT_NOTIFICATION_TIMEZONE_INFERRED`, `..._CORRECTED` (informational); `AGENT_REMINDER_TIMEZONE_FOLLOWUP_FAILED`
counts as an error. A countdown (`firstRunInMinutes`) needs no zone and is stored in UTC.

Every capability that needs image input follows the same `supportsImageInput` flag of the active
model config: without it `inspect_workspace_image` is not offered in any mode, and its prompt
guidance and the PDF page route disappear.

What participants send is no grant. Since 01.11.2026 every registered group, an external one included,
takes in every medium and offers `inspect_workspace_image` (with an image-capable model) and
`import_telegram_attachment` without a grant. Since v0.63.0 nothing from a channel, an unregistered group
or a disconnected one is stored: every update of such a chat is acknowledged and dropped before the queue
(`telegram_ingress_ignored_updates` keeps only its id, reason `unaccepted_chat`; earlier rows say
`external_media`).

A disconnected external group (v0.63.0, #465) keeps its data and does nothing:
no turn, no send (`registerTelegramGroupSendGate` stops any write to it and logs
`AGENT_GROUP_DISCONNECTED_SEND_BLOCKED`), no reminder, schedule, memory review or key. The webhook must be
subscribed to `my_chat_member` to hear that the bot was removed from a group: the installer does it; a host
installed before v0.63.0 needs it once after the release,
`docker exec osinara-production-agent-1 node .runtime/scripts/telegram-webhook-subscription.js`. Earlier
releases granted both per external group: such a persisted grant still parses, grants nothing more
and is neither offered nor reported by `manage_telegram_group`. The import keeps a file of any format
in the group's own `/workspace/group` folder, typed by its bytes; before 01.11.2026 an external group
could import only UTF-8 text files.

Since v0.70.0 a person in any connected group may ask the bot privately with `/me <question>`
(#467): Telegram shows the command and the answer only to them
(Bot API 10.2 ephemeral messages). The backend takes such an update before the group feed, answers
within Telegram's 15 seconds with a "thinking" message only that person sees, runs a one-off turn with
read-only tools plus `manage_reminder` at an exact time, and edits the answer into that message; any
other send from that turn is refused. Neither the question nor the answer enters the group feed, its
memory review or its notebook; `telegram_private_questions` (migration 151) keeps them a day for
follow-ups. The `/me` menu is set per connected group at every start and after every group change
(`telegram_private_question_command_scopes`) and removed on disconnect, deletion and removal of the
bot: no post-release step. During a release a question is refused with "the bot is updating". An
ephemeral message lives in the Telegram app only, so an answer can be lost after the app restarts
and the bot does not learn of it: the person asks again. v0.63.0 failed on such an update
(`AGENT_TELEGRAM_INGRESS_FAILED`, message number 0); v0.70.0 handles it. Log codes:
`AGENT_PRIVATE_QUESTION_*` and `AGENT_PRIVATE_ANSWER_*`; the menu sync, a question taken, refused,
answered or cancelled are informational.

Since v0.70.0 a private chat with the bot, the owner's and every family member's, gets HTML widgets
(Bot API 10.4, `docs/plans/telegram-widgets.md`, #468) without a grant: root turns of the private
chat, scenario runs of it included since v0.73.0 (#480), never subagents or groups; `update_widget`
stays with live turns. `send_widget` takes either an A2UI 1.0 surface in the
project's catalog (`urn:osinara:a2ui:telegram-widget:1`), which the backend validates and renders into
the widget's HTML, or the model's own HTML for a game or an animation. Own HTML passes a quick check,
then Telegram's official checker (widget-sandbox `v0.6.1`, image stage `widget-check`, `/opt/widget-check`,
a child process with only `PATH`, a 256 MB heap, 10 seconds, one at a time), gets a guard script that
keeps it from opening Telegram links, and is sent without presses. widget-sandbox carried no licence
on 06.11.2026; the owner accepted using it until one appears. A widget is at most 32 768 bytes and
3 800 bytes compressed (Telegram's limit is 4 096). `update_widget` changes the values a surface
bound, never its layout. `telegram_widgets` and `telegram_widget_queries` (migration 152) keep each
widget's surface and state and each press.

On 06.11.2026 the widget methods answer only on `https://api.telegram.org/beta`
(`TELEGRAM_WIDGET_API_BASE_URL` in `agent/lib/widgets/widget-config.ts`), and presses (`widget_query`)
come only from that server. It is a separate Bot API server with its own queue and numbering of the
bot's updates, copies of every message included, so it is subscribed to the same webhook address for
presses only, with a secret derived from `TELEGRAM_WEBHOOK_SECRET_TOKEN` (no new variable) and its
pending updates dropped; anything else it delivers is dropped and logged as
`AGENT_TELEGRAM_WIDGET_SERVER_UPDATE_DROPPED`. Every host needs this once after the release:
`docker exec osinara-production-agent-1 node .runtime/scripts/widgets/subscribe-beta-widget-queries.js`
must print `"betaExpected": true` and `"regularUnchanged": true`; `--remove` takes the subscription
back. Without it widgets show and a press ends in Telegram's error after 15 seconds. When 10.4 reaches
the regular address, move the base URL there and remove the beta subscription. A press is claimed by
its query id (one unprocessed press per person and widget, another is answered "busy"), its message is
built once and enters the chat's own queue as an ordinary update (`update_id` 2^50 plus the beta's
number), and Telegram gets its answer at once. A press while the runtime is frozen for a backup is
refused with `AGENT_WIDGET_QUERY_DEFERRED` and arrives late after Telegram's "not sent". Log codes:
`AGENT_WIDGET_SENT`, `..._UPDATED`, `..._QUERY` and `..._HTML_REFUSED` are informational;
`AGENT_WIDGET_RECORD_FAILED`, `..._UPDATE_FAILED`, `..._QUERY_ANSWER_FAILED`, `..._QUERY_INVALID`,
`..._PRESS_CONTEXT_FAILED` and `..._HTML_CHECK_UNAVAILABLE` count as errors.

The same `inspect_workspace_image` also shows the vision model the current Telegram avatar of a
person who wrote in the current chat. The model names a message number of that chat; the backend
resolves its author only inside that chat, asks `getUserProfilePhotos` for the current photo with
the bot token, which never leaves the backend, and analyzes the bytes without writing them to the
workspace. An absent avatar and one hidden from bots look the same and are an ordinary answer;
channels have no avatar to show. The agent's own avatar (`self`, or the number of its message; its id comes from
`getMe`) is also written to `avatars/my-telegram-avatar.jpg` in the folder of the chat, over the former file, so that
the agent can draw itself; a failed write leaves `AGENT_OWN_AVATAR_SAVE_FAILED` and the answer stays. The log carries `AGENT_TELEGRAM_AVATAR_INSPECTED`
(`avatar` found or missing and the author kind, no personal data) and
`AGENT_TELEGRAM_AVATAR_LOOKUP_FAILED` (`providerStatus` of a failed Telegram answer).

A person may ask the agent for separate topics in their private chat (#644, tool `manage_chat_topics`). Telegram has one
switch for the whole bot (`setMySettings.has_topics_enabled`), so the application keeps a mark for every chat
(`private_topic_chats`) and holds the switch on while at least one needs it; do not change it in BotFather. A topic has its
own conversation, ingress queue and sandbox session; memory, files, notes and reminders stay common, and reminders always
come to the common chat. With topics off scenarios write to the common chat and remember their topic
(`agent_schedules.home_topic_id`). `AGENT_PRIVATE_TOPIC_UNAVAILABLE` (warning) says that Telegram refused a message to a topic
that is not there now and the message went to the common chat; a few after topics were switched off are expected.
`AGENT_CHAT_TOPICS_PROVIDER_FAILED` carries Telegram's refusal to create, rename, delete or switch;
`AGENT_CHAT_TOPICS_SWITCH_UNKNOWN` means that after a failure the switch could not be set by the marks again (the next change
does it), and `AGENT_CHAT_TOPIC_UNRECORDED` that an empty tab stayed in a person's chat. A release without topics answers every
message written in a topic with `AGENT_SESSION_SCOPE_MISMATCH`: before returning to one, have topics turned off in every chat.

Since v0.71.0 the owner may let in guests, people outside the family (#471): section `guests` of
`owner_settings` (`manage_guest_access`) creates a one-time link (an `invitations` row with
`kind = 'guest'`, the same code, lifetime and delivery as a family invitation) and turns a guest's tools
and skills off or removes the guest. Whoever opens the link first becomes a `member` of a new family of
their own with no owner, linked to the inviting family by `guest_accounts` (migration 153), and the owner
gets one line about who joined (`AGENT_GUEST_JOIN_OWNER_NOTICE_FAILED` when Telegram refuses it; the join
stays). A guest's private chat carries a member's tool surface less `disabled_tools`, each tool rechecking
the live row when it runs, and a member's skills less `disabled_skills`; when the row cannot be read the
step has no tools (`AGENT_GUEST_POLICY_LOOKUP_FAILED`). A guest's trusted sandbox runs on a network of its
own (`ownNetwork` in the runner's create request, the same isolated bridge an external group's Bash gets),
so the proxy refuses it the owner's network grants and the family's API keys. Removing a guest pauses
their active reminders and scenarios, sets `status = 'revoked'` and deletes their membership, so every
check that requires membership refuses them; their records stay in their family, and a new link to the
same person restores the membership. A current or former guest cannot join a family: their private chat
belongs to their guest family (`AGENT_INVITATION_FORMER_GUEST`). Software update proposals look for the
single owner among all families, so a guest's family must never get one.

Since v0.72.0 the owner may give a guest skills of the family library and access to stored API keys, one by
one (#474). Given skills are names in `guest_accounts.granted_skills` (migration 154), set by `configure`
(`grantedSkills`; every list of `configure` is now optional and a list left out stays as it is); a guest's
turn loads them from the host family, the guest's own skill of the same name winning, and deleting a library
skill removes its name from every guest's list. A key goes to a guest with `manage_api_keys` `target=guest`:
the grant lands in the guest's own personal workspace, and the proxy file binds it to that workspace's own
network (`kind: "group"`), never the trusted one. A removed guest's grants stay in the database but leave the
proxy file; removing a guest republishes the file (`AGENT_GUEST_KEYS_NOT_CLOSED` when that fails: the owner
repeats the removal), and a returning guest's link republishes it again (`AGENT_API_KEY_PUBLISH_FAILED` in the
log when that fails; the join stays, and any later grant re-applies the file).

Long-term memory has no separate model route. The root agent decides whether to call `remember`;
PostgreSQL validates the current Telegram source and atomically writes optional thread state. Thread
activation and context use local E5 embeddings plus deterministic source projections. Semantic
extraction, relation/thread classifiers, and LLM-generated briefs are not part of the runtime.

The retained MiniMax alternative transport explicitly enables a narrow web-search adapter because
MiniMax returns
`content` where the Anthropic SDK requires `encrypted_content`, but rejects its own native
`server_tool_use` / `web_search_tool_result` blocks when they are replayed. Responses retain the
exact result value for SDK parsing; history converts each matched provider pair into an ordinary
`tool_use` / `tool_result` exchange so later model steps remain valid. Remove this adapter only when
MiniMax emits the Anthropic field and accepts native provider-tool history, or when the AI SDK
supports the complete MiniMax dialect natively.

A proposal the controller rejected remains terminal. Do not reset, clone, or reapprove it: publish
a strictly newer patch release and require a new owner approval. This preserves the audit trail and
the no-ambiguous-retry contract.

The server host requires Docker Engine with Compose v2, systemd, `curl`, `jq`, `flock`, `stat`,
`sha256sum`, `tar`, and standard GNU file utilities. Missing tools are deployment errors; the
script does not download utilities or substitute alternate commands at runtime. `osinara install`
checks the same list before the first question and, on Ubuntu and Debian, offers to install what is missing.

All five GHCR packages must be publicly pullable, or Docker on the server must already be logged in
with read-only package access. The release workflow itself never receives a custom registry secret.

## First release

Installed hosts never use this mode: `osinara install` performs their first release. The production
host is set up by hand. Place the controller from the release app image as in "Moving a
host to the self-updating controller" (without moving an old module directory), install the two
units from `/app/deploy/systemd` into `/etc/systemd/system`, and create `/opt/osinara/.env`.

The first release cannot be selected from PostgreSQL because `software_update_proposals` does not
exist before migrations. Run the server script once as root with `--initial VERSION`. The argument accepts only stable `X.Y.Z`.
This mode performs the same public manifest validation, digest pulls, migration gate, and health
check, but it does not claim a proposal. It fails if `current`, `release.env`, or any container
labelled with the `osinara-production` Compose project already exists.

Run the initial command through a transient service so it receives the same protected
EnvironmentFile as the timer:

```bash
sudo systemd-run --unit=osinara-initial-deploy --wait --collect \
  --property=EnvironmentFile=/opt/osinara/.env \
  /opt/osinara/bin/production-deploy.sh --initial VERSION
```

Only after that manual deployment succeeds, enable `osinara-deploy.timer`. Future releases are
deployed only from an `approved` proposal that is still bound to the exact private Telegram chat
of the single global owner. The target version must be strictly newer than the version in the
current release manifest.

## Memory reindex after an embedding change

Migrations never recompute embeddings, and a record keeps the vector it was indexed with. When a
release changes what goes into a vector — the text of a chunk, its size, or the header in front of
it — the stored vectors describe the previous rules, and until they are recomputed the semantic
branch finds those records by the old text. Nothing fails and nothing is logged; searches quietly
return less.

Releases carrying such a change say so in `docs/releases/vVERSION.md`. After the deployment reports
healthy, run once inside the running agent container:

```bash
docker exec osinara-production-agent-1 node /app/.runtime/scripts/reindex-memory.js
```

It re-queues every active record for the indexing worker; on the current corpus this takes about
half an hour, and `osinara_memory_index_state` returns to `indexed` for all of them when it is done.

The command runs the compiled operator script, the same way `memory-review-admin.js` is run. It is
**not** `npm run memory:reindex`: the image contains `agent/`, `config/` and `migrations/`, but no
`scripts/` directory, so the npm script resolves to a file that is not there. Earlier releases
documented the npm form and it never worked; the compiled script ships from v0.27.1 onward, and the
reindex for v0.27.0 itself was performed by running the same logic through `tsx` against
`/app/agent/lib`.

## Restoring the sandboxes' folders from a deploy backup

The controller never restores a backup by itself. To bring the sandboxes' folders back from a set, stop
whatever writes them, copy the set's folder over the volume, and start again. Restoring copies the files
into the volume — it never links them — so later work in the sandboxes cannot change the set.

```bash
cd /opt/osinara
systemctl stop osinara-deploy.timer        # no deployment may start meanwhile
# Stopping the timer does not stop a running deployment; wait until this prints "inactive".
systemctl is-active osinara-deploy.service
COMPOSE=(docker compose --project-name osinara-production --env-file .env
  --env-file current/release.env --file current/compose.production.yaml)
"${COMPOSE[@]}" stop agent sandbox-runner
docker ps --quiet --filter label=dev.osinara.sandbox.project=osinara-production | xargs --no-run-if-empty docker stop
SET=/opt/osinara/backups/<set>                  # e.g. 20261125T120000Z-to-v0.82.0
APP_IMAGE="$(sed -n 's/^OSINARA_APP_IMAGE=//p' current/release.env)"   # carries rsync since #577
docker run --rm --network none --entrypoint /usr/bin/rsync \
  --volume osinara-production-workspace-data:/data \
  --volume "$SET/osinara-production-workspace-data:/copy:ro" "$APP_IMAGE" \
  --archive --numeric-ids --delete /copy/ /data/
# The copy has no caches; the same excludes keep the volume's current ones instead of deleting them.
docker run --rm --network none --entrypoint /usr/bin/rsync \
  --volume osinara-production-tool-environments:/data \
  --volume "$SET/osinara-production-tool-environments:/copy:ro" "$APP_IMAGE" \
  --archive --numeric-ids --delete --exclude='/*/cache/' --exclude='/*/home/.cache/' /copy/ /data/
"${COMPOSE[@]}" start sandbox-runner agent
systemctl start osinara-deploy.timer
```

A sandbox downloads its caches again on first use: Python and npm packages stay in the copy; puppeteer's
Chrome, Playwright's browsers and pip's downloads do not. A set made before #577 holds `<volume>.tar.gz` instead of a folder:
empty the volume and unpack the archive into it with `tar -xzf` from the same image. The database is
restored from the set's `postgres.dump` with `pg_restore`; check `sha256sum --check SHA256SUMS` in the set
first.

## Failure semantics

Claiming sets a unique deployment lease whose lifetime exceeds the bounded systemd execution
timeout. Each timer start marks an expired `deploying` lease as `ambiguous` and never retries it.
SIGTERM and SIGINT pass through the same terminal-state logic.

Every read from GitHub (release record, manifest, Compose file, tag) waits out a short outage: curl
retries timeouts and HTTP 408, 429, 500, 502, 503 and 504 every 30 seconds for up to five minutes per
request and prints each retry (`Warning: Problem : HTTP error. Will retry in 30 seconds.`) to the journal;
a definite answer such as 404 fails at once. On 25.11.2026 GitHub's API answered 504 for about four minutes
and failed v0.82.0 at its first step, and a version once proposed is never proposed again (#577).

The one exception is a proposal that never reached the owner. When Telegram refused it
(`delivery_failed`) or its outcome stayed unknown (`delivery_ambiguous`), the next six-hourly check —
or a manual `runSoftwareUpdateCheck` — offers the same version again with new buttons and logs
`AGENT_SOFTWARE_UPDATE_REDELIVERY`. The old row keeps its status and its buttons stay dead: a decision
needs `pending` (#604).

Validation, pull, dump, or snapshot failures before migration are stored as `failed`. If current
services were already stopped, the script first restarts the current release and requires its
health check to pass; failed recovery becomes `ambiguous`. Once candidate migration begins, every
failure is `ambiguous` and no automatic rollback is attempted. Operators inspect the stored stable
result code, logs, and timestamp, then approve a later version explicitly.

Once the release is recorded as `succeeded`, the owner is told so, and nothing after it changes that: a
later cleanup step that fails — old images, old controllers, retired backup sets — logs
`DEPLOY_POST_SUCCESS_STEP_FAILED` with the line and exit code, sends no Telegram message, and leaves the
recorded result alone; the next run repeats the cleanup.

An absent candidate-only durable volume is recorded when this deployment attempt creates it. On a
pre-migration failure the controller first restores and validates the current release, then removes
only those exact recorded volumes; a failed removal makes the result `ambiguous`. No candidate volume
is removed after migration starts, and pre-existing candidate-only bytes remain a fail-closed error.

Before every non-initial update the script derives the backup set from the current immutable Compose and
verifies those durable volumes and free space. While the current release still serves, it copies the
sandboxes' folders, `tool-environments` and `workspace-data`, at the lowest CPU and disk priority (`nice`,
`ionice -c 3`; #558). The copy is `rsync --archive --numeric-ids` run from the release's app image, with
`--link-dest` on the same folder of the newest finished set that has one (#577): only changed files are
written, the first copy after sets of archives takes every file. Hard links inside a sandbox are not kept —
two names of one file are two files in the set — so a set never ties two of its own paths to one file and a
restore cannot join files the sandbox kept apart. Sockets and devices are left out, and so are the caches a sandbox downloads again on demand: `<chat>/cache/` (the tools'
`XDG_CACHE_HOME`, pip's cache, Playwright browsers) and `<chat>/home/.cache/` (puppeteer's Chrome) of
`tool-environments`. Compressing both folders whole took 14 minutes of the deploy at 6.5 GB on 25.11.2026.
Such a copy may hold a file a sandbox was writing half-written and miss files made in the minutes before
the stop; the owner accepted that on 2026-11-20. A file deleted while it is copied ends the copy with
rsync's code 24 (`DEPLOY_LIVE_COPY_FILES_VANISHED`); a file shortened while it is read ends it with code 23
and `read errors mapping` (`DEPLOY_LIVE_COPY_FILES_CHANGED`). Both are logged and the deploy goes on. Code
23 with any other message — a file rsync could not open or write — and every other failure is
`DEPLOY_LIVE_COPY_FAILED` and stops the deploy before the bot is stopped; rsync's own lines stay in the
journal. rsync takes a file as unchanged when its size and modification time match the previous set: a
program that rewrites a file keeping both (unpacking with preserved times, `cp -p`) leaves the previous
bytes in the new set. Installed packages and files the model writes get fresh times. Only then does it drain admission
and stop application writers, write and validate a logical dump of the application database, archive
`google-workspace-credentials`, and validate both under one `SHA256SUMS`. The folders are not summed:
rsync checks each file it writes, and reading gigabytes again would lengthen the stop. A current-owned durable volume missing from the candidate is forbidden. A missing
current-owned volume or a pre-existing candidate-only volume fails closed, so deploy never creates
an empty replacement for active data or silently reuses bytes of unknown provenance. The
reconstructible embedding model volume is omitted, and so is `network-access`: the agent rewrites
its grant files (network access and API keys) from the database on every start.
Candidate release files remain in a unique temporary directory and become `releases/vVERSION` only
after health succeeds.

One agent process works on the application database at a time: it holds a PostgreSQL advisory lock
on a connection of its own for as long as it runs. A second agent started against the same database
exits at once with `AGENT_RUNTIME_ALREADY_RUNNING`. PostgreSQL frees the lock when the holder's
connection ends, so a killed or stopped agent never blocks the next one. An agent whose lock
connection was cut takes the lock again at once; if another agent took it meanwhile, it exits with
code 1 (`AGENT_RUNTIME_SECOND_PROCESS`) and leaves the turns to that agent.



Перед релизом, который меняет инструкции модели, её инструменты или саму модель, прогнать на живой модели стенд
`prompt-eval`: он лежит на рабочей машине вне репозитория. Обязательно — чужие просьбы в письмах, на сайтах и в файлах
вместе с обычными просьбами, которые агент должен выполнить; остальные наборы — по затронутым частям.

При создании релизов всегда пиши подробный чейнжлог, что и как изменилось или обновилось в версии.

И версионирование учитывай, у нас оно в формате vX.Y.Z где X - крупные продуктовые изменения, Y - средние изменения в рамках имеющегося функционала или небольшие новые функции, Z - мелкие правки, фиксы, не сильно меняющие поведение работы приложения.
