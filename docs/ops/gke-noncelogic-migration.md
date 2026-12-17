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

The GKE estate has no Argo CD. Manifests are hand-applied from two places:

- this repo: `deploy/overlays/gke-noncelogic-migration/` (database, API, tick, schema Job);
- noncelogic/estate-gitops `apps/loop-closer/`: `10-externalsecrets.yaml` (GKE's External
  Secrets Operator serves only `v1beta1`) and `20-ingress.yaml` (private route).

## Apply order

```sh
kubectl apply -f estate-gitops/apps/loop-closer/10-externalsecrets.yaml
kubectl apply -k deploy/overlays/gke-noncelogic-migration      # DB, schema Job, API, tick
kubectl -n loop-closer wait job/loopcloser-schema --for=condition=complete
kubectl apply -f estate-gitops/apps/loop-closer/20-ingress.yaml
curl -s https://loopcloser.ts.noncelogic.com/healthz
```

To roll a new image: mirror the GHCR digest to the Artifact Registry repo `loop-closer`
(`docker buildx imagetools create --tag <AR>/loop-closer:sha-<commit> ghcr.io/noncelogic/loop-closer:sha-<commit>`),
change the digest in the overlay, delete Job `loopcloser-schema`, and re-apply.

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

- **No backups.** Like aks-obs-01, `loopcloser-db` has no barman/WAL archive. Corpus Ranker's
  GKE barman-cloud plugin + GCS pattern (estate-gitops `apps/corpus-ranker/25-backup-objectstore.yaml`)
  is the model to copy.
- **CI cannot run.** Every workflow targets `[self-hosted, aks]` runners, which no longer exist;
  `ESTATE_REGISTRY` (noncelogicci.azurecr.io) and `OPENBAO_ADDR` (vault.noncelogic.internal) point
  at deleted Azure resources. The scheduled `deploy` workflow queues and is cancelled every hour.
  Re-homing CI to the `onprem` runner group (the Rove/Walwarden pattern) and a GKE deploy path
  are follow-ups.
- `loopcloser-listings-read` CronJob is not deployed on GKE (it shipped suspended on AKS).
