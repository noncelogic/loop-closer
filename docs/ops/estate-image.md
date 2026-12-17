# Estate image publish

`.github/workflows/estate-image.yml` runs on every merge to `main`. It builds
the loopcloser image on the on-prem org runner group (`runs-on: onprem`, as
every `ci` job does) and pushes it to the estate registry, Google Artifact
Registry repository `loop-closer`, as `loopcloser:sha-<commit>`, i.e.
`<ESTATE_REGISTRY>/loopcloser:sha-<full commit sha>`. GKE
`noncelogic-migration` pulls from that repository with its node service
account (no pull secret). The workflow never touches a cluster: rollout pins
the digest in `deploy/overlays/gke-noncelogic-migration`
(docs/ops/gke-noncelogic-migration.md).

History: the publish first targeted the `passband-ci` runners (registered only
for `noncelogic/loopmentum`, so nothing started; LC-ESTATE-IMAGE-RUNNER), then
the Azure ARC org scale set `[self-hosted, aks]` with an OpenBao-custodied ACR
push credential (LC-EST-PUBLISH-RUNNER, LC-EST-IMAGE-PUBLISH). The Azure estate
(aks-ci-01, aks-obs-01, ACR `noncelogicci`, the estate OpenBao address) was
deleted on 2026-11-28, so since 2026-12-17 every job runs on the on-prem runner
group that noncelogic/fidemra and noncelogic/rove use (loop-closer was granted
access to org runner group `onprem`), and the push goes to Artifact Registry.
The `estate-image-hosted-v1` concurrency group serialises pushes without
cancelling a run in progress. The runner image has no node, so jobs that run
node set it up with `actions/setup-node`. `tests/workflows/runners.test.ts`
checks this.

This page lists configuration **by name only**. No key or credential exists
for the publish, and none goes in this repository.
`tests/deploy/image-workflow.test.ts` checks that this page names exactly what
the workflow reads.

## Repository variables

Set under *Settings → Secrets and variables → Actions → Variables* on
`noncelogic/loop-closer`. These are configuration, not secrets. The
pull-request check fails with `<NAME> is not set` if any of them is empty.

| Variable | Read by | Holds |
| --- | --- | --- |
| `ESTATE_REGISTRY` | `estate-registry-inputs.mjs`, the login step, `estate-registry-retry.mjs`, `docker/build-push-action` | Artifact Registry repository GKE pulls from (`us-east1-docker.pkg.dev/gen-lang-client-0004806238/loop-closer`); the image is pushed as `<ESTATE_REGISTRY>/loopcloser:sha-<commit>`. `tests/deploy/estate-registry.test.ts` checks it |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `estate-registry-inputs.mjs`, `google-github-actions/auth` | Full resource name of the Workload Identity provider below |
| `GCP_PUBLISH_SERVICE_ACCOUNT` | `estate-registry-inputs.mjs`, `google-github-actions/auth` | Email of the publish service account below |

## Publish identity

- **Service account:** `loop-closer-publish` (project
  `gen-lang-client-0004806238`). Its only grant is
  `roles/artifactregistry.writer` on repository `loop-closer` (us-east1). No
  key exists.
- **Workload Identity Federation:** pool `loop-closer-github`, OIDC provider
  `loop-closer-publish` (issuer `https://token.actions.githubusercontent.com`),
  attribute condition: `repository == 'noncelogic/loop-closer'`,
  `ref == 'refs/heads/main'` and `workflow == 'estate-image'`. The pool's
  `attribute.repository/noncelogic/loop-closer` principal set holds
  `roles/iam.workloadIdentityUser` on the service account. Same pattern as
  Rove's `rove-github`/`rove-deploy` (meta-harness
  devops/gcloud-migration/STATUS.md).
- The `publish` job (`permissions: id-token: write`) runs
  `google-github-actions/auth` with `token_format: access_token` and
  `create_credentials_file: false`, then pipes the token to
  `docker login --username oauth2accesstoken --password-stdin`. A
  pull-request token cannot become this identity.

## Node base image

The Dockerfile takes its node base for both stages from `ARG NODE_IMAGE`
(default `node:24-bookworm-slim`). The publish builds with
`NODE_IMAGE=<ESTATE_REGISTRY>/node:24-bookworm-slim`: `node:24-bookworm-slim`
mirrored into the `loop-closer` Artifact Registry repository (copied by digest
with `docker buildx imagetools create` on 2026-12-17; re-copy to pick up a
newer node). It pulls nothing from `registry-1.docker.io`: run 44531071209 got
`429 Too Many Requests` there on a shared egress IP (LC-EST-BASE-FROM-ACR). The
pull-request `estate-image-dry-run` holds no registry credential and keeps the
default. `tests/ci/estate-image-workflow.test.ts` checks both.

## Bounded wait on the registry

The base pull and the image push are the publish's two external registry
operations, so both run through `.github/scripts/estate-registry-retry.mjs`
(LC-EST-PUBLISH-BOUNDED-WAIT, policy main-stays-green): `pull` fetches
`<ESTATE_REGISTRY>/node:24-bookworm-slim` before the build (buildx uses the
`docker` driver, so the build takes the base from the daemon's image store),
the build loads the image without pushing, and `push` pushes
`<ESTATE_REGISTRY>/loopcloser:sha-<commit>` and records the returned digest as
the step's `digest` output. A transient registry failure (HTTP 429/5xx,
timeouts, dropped connections) is retried up to 5 attempts with backoff of 5,
10, 20 and 40 seconds; at the cap the step fails with the last registry error.
A credential or reference error (`unauthorized`, `denied`, `not found`,
`manifest unknown`, an invalid reference) or any unrecognised failure fails on
the first attempt. `test/deploy/estate-image.test.ts` checks it.

## Pull-request dry run

The publish acts only on `main`, so every pull request proves it first: the
`ci` workflow's `estate-image-dry-run` job builds the same context and
Dockerfile on the on-prem runner group, tags it `loopcloser:sha-<commit>`
without a registry, pushes nothing, and runs the listings-read CronJob's
command (`node dist/portal-read.js`) in the built image through
`.github/scripts/estate-image-smoke.sh`. It reads no secret and no repository
variable. `test/deploy/estate-image.test.ts` checks the job and runs the same
build and smoke check.

The `ci` workflow's `estate-image-inputs` job dry-runs the registry inputs:
it runs `.github/scripts/estate-registry-inputs.mjs check` with the same
variables, checks each is set and well-formed and that the registry host
answers the registry API (`GET /v2/` → 200 or 401). It mints no token, reads no
secret, and fails naming the missing input. `tests/ci/estate-image-workflow.test.ts`
and `test/ci/estate-image-workflow.test.ts` run the script against a local
stand-in registry.

Both dry runs gate the merge: the `ci` workflow's `gate` job needs every
other `ci` job and fails unless each succeeded, and branch protection on
`main` requires `gate`, strict (policy main-stays-green).
`tests/ci/ci-result.test.ts` checks the job.

## Verifying a publish

1. Merge to `main`, then check that the `estate-image` run's `publish` job
   passes (`gh run list --workflow estate-image`).
2. If *Become the publish identity* fails, the Workload Identity provider's
   condition or the service account binding does not admit this run.
3. If the login or push fails with `denied`, `loop-closer-publish` lacks
   Artifact Registry writer on `loop-closer`.
4. Check that the registry has `loopcloser:sha-<commit>` for the merged commit
   (`gcloud artifacts docker tags list <ESTATE_REGISTRY>/loopcloser`).
5. Read the pushed digest, source commit and run id from the publish job's
   *Record pushed digest* step (job summary *Pushed loopcloser image*).

## Promoting a verified digest (retired aks-obs-01)

On GKE, pin the digest in `deploy/overlays/gke-noncelogic-migration` as
docs/ops/gke-noncelogic-migration.md describes. The aks-obs-01 procedure below
is kept as the record of the retired estate.

`deploy/overlays/aks-obs-01` pins the image by digest only after that digest
has been pulled on aks-obs-01 (LC-EST-IMAGE-READY, rule
`policies/placement-defaults.yaml#estate`):

1. Take the digest from a successful publish run (above). Never type one in.
2. Through the DevOps route, pull `<ESTATE_REGISTRY>/loopcloser@<digest>` on
   aks-obs-01 in namespace `loop-closer` with the `loopcloser-registry-pull`
   Secret synced from `kv/loopcloser/registry-pull`.
3. In one change, add `deploy/overlays/aks-obs-01/image-evidence.json` and
   replace the overlay's `newTag` with `digest: <digest>`. The record holds no
   credential value:

   ```json
   {
     "image": "<ESTATE_REGISTRY>/loopcloser",
     "digest": "sha256:<pushed digest>",
     "publish": { "workflow": "estate-image", "job": "publish", "run": <run id>, "sourceCommit": "<40-hex commit>" },
     "pull": {
       "cluster": "aks-obs-01", "namespace": "loop-closer",
       "credential": "kv/loopcloser/registry-pull", "pullSecret": "loopcloser-registry-pull",
       "route": "DevOps", "digest": "sha256:<pulled digest>",
       "verifiedAt": "<ISO 8601 time>", "evidence": "<where the pull's nonsecret log is kept>"
     }
   }
   ```

`tests/deploy/aks-obs-01-overlay.test.ts` ("the overlay pins the loopcloser
image by the digest the publish workflow pushed") checks the record and the
overlay; it is reported as todo until the record exists, and a digest pinned
without it fails.
