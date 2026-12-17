# Loop Closer on GKE `noncelogic-migration`

Loop Closer was restored on the Google Cloud estate on 2026-12-17, after the Azure
cluster aks-obs-01 was deleted (meta-harness `devops/gcloud-migration/04-core-services.md`,
step 5). This page is the runbook and the restore record.

## Where it runs

| Thing | Value |
|---|---|
| Cluster | GKE `noncelogic-migration` (project `gen-lang-client-0004806238`, us-east1-b) |
| Namespace | `loop-closer` |
| API | Deployment `loopcloser`, Service `loopcloser` (:80 → 8080) |
| Private URL | `https://loopcloser.ts.noncelogic.com` (tailnet only; shared Gateway `ingress-internal/ts-internal`, VIP 10.142.0.6) |
| Database | CNPG `loopcloser-db`, 2 instances, PostgreSQL 17, storage class `plane-standard-hdd` |
| Image | `us-east1-docker.pkg.dev/gen-lang-client-0004806238/loop-closer/loop-closer@sha256:3f76f255…` = `ghcr.io/noncelogic/loop-closer:sha-80ee5312…` (same digest, mirrored) |
| API keys | OpenBao `kv/loopcloser/api` (principals `joe`, `hermes`) → Secret `loopcloser-api-keys` |
| Timer | CronJob `loopcloser-tick`, every minute, unsuspended |
| Backups | barman-cloud plugin → `gs://noncelogic-azure-exit/cnpg-backups/loop-closer/loopcloser-db/`: continuous WAL + daily base (ScheduledBackup `loopcloser-db-daily`, 03:15 UTC), 30d retention |

The GKE estate has no Argo CD. Manifests are hand-applied from two places:

- this repo: `deploy/overlays/gke-noncelogic-migration/` (database, API, tick, schema Job);
- noncelogic/estate-gitops `apps/loop-closer/`: `10-externalsecrets.yaml` (GKE's External
  Secrets Operator serves only `v1beta1`), `20-ingress.yaml` (private route) and
  `25-backup.yaml` (barman-cloud ObjectStore + daily ScheduledBackup).

## Apply order

```sh
kubectl apply -f estate-gitops/apps/loop-closer/10-externalsecrets.yaml
kubectl apply -f estate-gitops/apps/loop-closer/25-backup.yaml  # ObjectStore before the Cluster names it
kubectl apply -k deploy/overlays/gke-noncelogic-migration      # DB, schema Job, API, tick
kubectl -n loop-closer wait job/loopcloser-schema --for=condition=complete
kubectl apply -f estate-gitops/apps/loop-closer/20-ingress.yaml
curl -s https://loopcloser.ts.noncelogic.com/healthz
```

To roll a new image: every merge to `main` publishes
`us-east1-docker.pkg.dev/gen-lang-client-0004806238/loop-closer/loopcloser:sha-<commit>`
(`.github/workflows/estate-image.yml`, docs/ops/estate-image.md); take the digest from that
run's *Record pushed digest* step, set the overlay's `images` entry to
`newName: …/loop-closer/loopcloser` with that `digest`, delete Job `loopcloser-schema`, and
re-apply. (The image running since the restore is the GHCR image mirrored as
`…/loop-closer/loop-closer@sha256:3f76f255…`.)

## Backups

`loopcloser-db` archives WAL continuously and takes a daily base backup through the
barman-cloud plugin (ns `cnpg-system`), the same pattern as Corpus Ranker. The overlay adds
the plugin (`barmanObjectName: loopcloser-db-backup`, WAL archiver) and the Workload Identity
annotation (compute SA `989981582956-compute@developer`, which has conditional objectAdmin on
the `cnpg-backups/loop-closer` prefix of bucket `noncelogic-azure-exit` and a
workloadIdentityUser binding for KSA `loop-closer/loopcloser-db`). The ObjectStore and the
ScheduledBackup are in estate-gitops `apps/loop-closer/25-backup.yaml`.

- Verified 2026-12-17: Cluster condition `ContinuousArchiving=True`; manual Backup
  `loopcloser-db-base-validate` completed, backupId `20261217T044337`; first recoverability
  point 2026-12-17T04:43:47Z.
- Check: `kubectl -n loop-closer get backup` (newest `completed`) and
  `kubectl -n loop-closer get objectstore loopcloser-db-backup -o jsonpath='{.status}'`.
- Restore: create a new Cluster (never over the live one) with `bootstrap.recovery.source`
  naming an `externalClusters` entry that uses plugin `barman-cloud.cloudnative-pg.io` with
  `barmanObjectName: loopcloser-db-backup` and `serverName: loopcloser-db`.

## Restore record (2026-12-17)

- Source: `gs://noncelogic-azure-exit/disk-exports/loopcloser-db-2.vhd` generation
  `1795984247705230`, SHA-256 `6d50d589…f16883` (matched the copy manifest). Disk 2 was the
  primary at shutdown (no `standby.signal`, later checkpoint than disk 1).
- Method: the ext4 filesystem was read without mounting (`debugfs rdump /pgdata`), started in
  an isolated, network-less PostgreSQL 17.12 container (CNPG configs replaced with a minimal
  local one). It started cleanly: "database system was shut down at 2026-11-28 23:45:49 GMT",
  so no WAL replay was needed. Recovery point = that clean shutdown.
- Logical `pg_dump -Fc` (160 KB) loaded into a fresh `loopcloser-db` with `pg_restore
  --exit-on-error` (exit 0). Row counts match the source exactly: loops 77, nodes 90,
  loop_members 154, ledger_events 77, loop_state_transitions 16, schema_migrations 4 (0001–0004),
  edges/communications/outbox/send_requests 0. Grants to `loopcloser_app` preserved.
- The schema Job then reported `migrate: schema is up to date`.
- Scratch copies (VHD, extracted data, dump) were deleted from the jump box afterwards.

## Known gaps

- **CI** was re-homed on 2026-12-17 (loop-closer#95): every workflow runs on the on-prem org
  runner group `onprem` (opened to public repositories for loop-closer; fork-PR runs need
  approval for all external contributors), and the estate image goes to Artifact Registry
  through Workload Identity (docs/ops/estate-image.md). There is still no automated GKE
  deploy: rolls are by hand as above.
- `loopcloser-listings-read` CronJob is not deployed on GKE (it shipped suspended on AKS).
