#!/usr/bin/env node
// Estate registry inputs for the loopcloser estate image (LC-EST-IMAGE-PUBLISH),
// checked on every pull request by ci.yml `estate-image-inputs` so the main-only
// publish (.github/workflows/estate-image.yml) cannot fail on a missing input.
//
// Since the Azure estate was deleted (2026-11-28) the image goes to Google
// Artifact Registry repo `loop-closer` (GKE noncelogic-migration pulls it with
// its node service account). The publish signs in with GitHub OIDC through
// Workload Identity Federation (pool loop-closer-github, provider
// loop-closer-publish: this repository, refs/heads/main and workflow
// `estate-image` only) as service account loop-closer-publish, which holds
// Artifact Registry writer on that repository only. No key exists and no
// repository secret is read. Repository variables:
//   ESTATE_REGISTRY                  <region>-docker.pkg.dev/<project>/<repository>
//   GCP_WORKLOAD_IDENTITY_PROVIDER   projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>
//   GCP_PUBLISH_SERVICE_ACCOUNT      <name>@<project>.iam.gserviceaccount.com
//
//   node estate-registry-inputs.mjs check
//
// Validates each variable's form and that the registry host answers the
// registry API (an anonymous GET /v2/ answers 200 or 401). A pull-request
// token cannot become the publish identity (the provider accepts main only), so
// the check reads no credential. The first missing or malformed input fails
// with one ::error:: naming it (test/ci/estate-image-workflow.test.ts).
// Transient failures (network, HTTP 429/5xx) are retried a bounded number of times.

const INPUTS = [
  ["ESTATE_REGISTRY", /^[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+$/, "<region>-docker.pkg.dev/<project>/<repository>"],
  [
    "GCP_WORKLOAD_IDENTITY_PROVIDER",
    /^projects\/[0-9]+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/,
    "projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>",
  ],
  ["GCP_PUBLISH_SERVICE_ACCOUNT", /^[a-z][a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/, "<name>@<project>.iam.gserviceaccount.com"],
];
const ATTEMPTS = 3;
const RETRY_DELAY_MS = Number(process.env.REGISTRY_RETRY_DELAY_MS ?? 5000);
const REQUEST_TIMEOUT_MS = 20_000;

function fail(message) {
  console.log(`::error::${message}`);
  process.exitCode = 1;
}

/** GET <scheme>://<host>/v2/ answers as a registry (200 or 401), with bounded retries on transient failures. */
// REGISTRY_ENDPOINT overrides https://<host> (tests only).
async function registryAnswers(host) {
  const endpoint = process.env.REGISTRY_ENDPOINT ?? `https://${host}`;
  let last = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`${endpoint}/v2/`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (res.status === 200 || res.status === 401) return null;
      last = `HTTP ${res.status}`;
      if (res.status !== 429 && res.status < 500) return last;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
  }
  return last;
}

async function check() {
  for (const [name, form, shape] of INPUTS) {
    const value = process.env[name] ?? "";
    if (value === "") return fail(`${name} is not set (repository variable ${name})`);
    if (!form.test(value)) return fail(`${name} is not of the form ${shape}`);
  }
  const host = String(process.env.ESTATE_REGISTRY).split("/")[0];
  const why = await registryAnswers(host);
  if (why !== null) return fail(`ESTATE_REGISTRY host ${host} does not answer the registry API: ${why}`);
  console.log("estate registry inputs: ESTATE_REGISTRY, GCP_WORKLOAD_IDENTITY_PROVIDER, GCP_PUBLISH_SERVICE_ACCOUNT set; registry answers");
}

const mode = process.argv[2];
if (mode === "check") await check();
else fail(`usage: estate-registry-inputs.mjs check (got ${mode ?? "no mode"})`);
