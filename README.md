# Loop Closer (working title — name not final)

Joe Graham's personal loop-tracking system: it maintains a live, supersedable graph of who, what, and when — a who can be a person or a thing, a what an action or a thing, a when an event firing or a calendar event — related causally or otherwise, and drives open loops closed. In Joe's words, it "tracks who, what, when."

Internal-first: built for Joe's own loops and dogfooded on them. Externalisation is undecided — a premise-class decision that has not been made.

Documents in this folder:
- `INTENDED-USE.md` — founder-approved intended use (Joe Graham, 2026-11-07)
- `DEFINITIONS.md` — governing refined definitions (shared document, also filed under `projects/corpus-ranker/`)
- `SPEC.md` — buildable spec (covers both Corpus Ranker and Loop Closer)
- `TECH-STACK.md` — the decided tech stack (2026-11-07)

Project record: the canonical charter, spec, and plan for this project live in the meta-harness `projects/loop-closer/` folder; this repository is its code home.

## Development

Requires Node.js 24+ and Docker with the Compose plugin.

```sh
npm ci              # install (TypeScript toolchain only)
npm run typecheck   # tsc over src/ and tests/
npm run build       # emit dist/ — the loopcloser service skeleton
npm test            # node:test suite, including the Compose replica test
npm run replica:up  # one-command local replica: Postgres 17 + pgvector, `loopcloser` database
```

`compose.yaml` is the local replica of the deployment shape (TECH-STACK.md §2/§3). It binds
Postgres to `127.0.0.1:${LOOPCLOSER_PG_PORT:-5432}`; the credentials in it are local-only.

The loop model's Postgres schema is versioned SQL in `db/migrations/` (`NNNN_name.sql`, applied
once each, in order, recorded in `schema_migrations`). The service connects as the
`loopcloser_app` role, which can append to and read `ledger_events` but cannot update or delete
them. `tests/schema/` proves the schema on a fresh Compose replica.

The image ships those files and a migrate entrypoint that applies them:

```sh
docker run --rm -e DATABASE_URL=postgres://loopcloser:…@host:5432/loopcloser \
  ghcr.io/noncelogic/loop-closer node dist/migrate.js    # or `npm run migrate` after a build
```

It applies only the versions `schema_migrations` does not record, in filename order, each in one
transaction that also records its version, and stops at the first failure (rolled back, left
unrecorded, later files not run) with a nonzero exit. It refuses, before applying anything, a
database that holds loop tables but no `schema_migrations`. `MIGRATIONS_DIR` overrides the
directory (default `db/migrations` under the app root). `tests/schema/migrate.test.ts` covers it.

## Deployment

**Where it runs now (2026-12-17):** GKE `noncelogic-migration` (Google Cloud), namespace
`loop-closer`, private URL `https://loopcloser.ts.noncelogic.com` (tailnet only). aks-obs-01
and its Azure registry are gone; the AKS overlay and the ACR publish path below are historical
until CI is re-homed. The live deploy is `deploy/overlays/gke-noncelogic-migration/`, hand-applied;
runbook and the restore record: `docs/ops/gke-noncelogic-migration.md`.

`Dockerfile` builds the service image; CI (job `image`) publishes it to
`ghcr.io/noncelogic/loop-closer` on pushes to `main`. On the same pushes,
`.github/workflows/estate-image.yml` builds it on the estate's self-hosted ARC runners (`[self-hosted, aks]`) and pushes
`<estate registry>/loopcloser:sha-<commit>` to the registry aks-obs-01 pulls from, logging in
with loop-closer's push credential from OpenBao, `kv/loop-closer/registry-push` (docs/ops/estate-image.md). `deploy/base/` holds the kustomize
package for aks-obs-01 (namespace `loop-closer`, CNPG cluster `loopcloser-db`, API
Deployment/Service, per-minute tick CronJob shipped suspended, OpenBao ExternalSecrets), and
`deploy/overlays/aks-obs-01/` is what the estate's Argo CD syncs: it pins every loopcloser
container to one `<estate registry>/loopcloser:sha-<commit>` image and adds the schema Job
(`node dist/migrate.js`), a Sync hook ordered after the CNPG cluster and before the API, and
unsuspends the tick CronJob so armed Whens fire on the estate. Nothing in
this repo applies it to a cluster; rollout is estate-side GitOps. There is no public ingress.
`tests/deploy/manifests.test.ts` renders it with `kustomize` (or `kubectl kustomize`),
dry-runs it with `kubectl` and schema-validates it with `kubeconform` against pinned
schemas checked in under `tests/deploy/schemas/` (no network fetch); CI installs all
three tools, pinned (`.github/scripts/install-k8s-tools.sh`). Why kubeconform rather than a
kind server dry-run: `docs/decisions/manifest-schema-validator.md`.
