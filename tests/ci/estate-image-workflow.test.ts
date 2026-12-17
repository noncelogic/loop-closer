// LC-ESTATE-IMAGE-RUNNER acceptance: .github/workflows/estate-image.yml runs
// on a runner noncelogic/loop-closer can actually use, so a push to main
// publishes loopcloser:sha-<commit> instead of queueing forever.
//
// The passband-ci ARC scale set is registered only for noncelogic/loopmentum
// (meta-harness devops/aks/ci-runners/README.md); estate-image runs that asked
// for it never started (run 44147944903 queued from 2026-11-17T18:26Z, later
// runs cancelled behind it in the `estate-image` concurrency group).
// Every loop-closer job now runs on the on-prem org runner group `onprem`
// (runs-on onprem; the Azure ARC scale set [self-hosted, aks] was deleted with
// the Azure estate on 2026-11-28); GitHub-hosted runners are
// against policy no-github-hosted-runners (tests/workflows/runners.test.ts).
// Static check of the workflow files: nothing here reaches GitHub, a runner or
// a registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parse } from "yaml";

const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const WORKFLOWS = join(repoRoot, ".github", "workflows");
type Obj = Record<string, any>;

// Runner labels registered only for another repository's runners. A job that
// asks for any of them never starts in loop-closer.
const OTHER_REPO_ONLY_LABELS = ["passband-ci"];

// The on-prem org runner group, which loop-closer is granted access to.
const ORG_SCALE_SET = ["onprem"];

function load(file: string): Obj {
  return parse(readFileSync(join(WORKFLOWS, file), "utf8")) as Obj;
}

function labels(job: Obj): unknown[] {
  const runsOn = job["runs-on"];
  return Array.isArray(runsOn) ? runsOn : [runsOn];
}

/** Why a job's runs-on is not one loop-closer can use, or null when it is. */
function unavailable(job: Obj): string | null {
  const ls = labels(job);
  if (ls.length === 0 || ls[0] === undefined) return "no runs-on";
  for (const l of ls) {
    if (typeof l !== "string") return `label ${JSON.stringify(l)} is not a literal string`;
    if (l.includes("${{")) return `label ${l} is computed`;
    if (OTHER_REPO_ONLY_LABELS.includes(l)) return `label ${l} is registered only for another repository`;
  }
  if (ls.length !== ORG_SCALE_SET.length || ORG_SCALE_SET.some((l, i) => ls[i] !== l)) {
    return `runs-on ${JSON.stringify(job["runs-on"])} is not the on-prem runner group ${JSON.stringify(ORG_SCALE_SET)}`;
  }
  return null;
}

test("the estate image job targets a runner label available to loop-closer", () => {
  const wf = load("estate-image.yml");
  const jobs = wf["jobs"] as Obj;
  assert.ok(Object.keys(jobs).length > 0, "the estate image workflow has jobs");
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(unavailable(job as Obj), null, `job ${name}: ${unavailable(job as Obj)}`);
  }

  // Same runner family as loop-closer's ci, whose jobs do start.
  const ci = load("ci.yml");
  const ciLabels = new Set(Object.values(ci["jobs"] as Obj).flatMap((j) => labels(j as Obj)));
  for (const [name, job] of Object.entries(jobs)) {
    for (const l of labels(job as Obj)) {
      assert.ok(ciLabels.has(l), `job ${name}: label ${String(l)} is one ci.yml already runs on (${[...ciLabels].join(", ")})`);
    }
  }

  // Image pushes stay serialised without cancelling a run in progress, in a
  // fresh group (estate-image-hosted-v1): the old `estate-image` group is
  // still held by run 44147944903, queued for the passband-ci label that no
  // longer exists, so every hosted run waiting in that group was cancelled.
  assert.deepEqual(wf["concurrency"], { group: "estate-image-hosted-v1", "cancel-in-progress": false });
  // Publication stays main-only.
  assert.deepEqual(Object.keys(wf["on"] as Obj), ["push"]);
  assert.deepEqual((wf["on"] as Obj)["push"], { branches: ["main"] });
});

test("a job that targets a runner label registered only for another repository is caught", () => {
  for (const runsOn of [
    ["self-hosted", "passband-ci"],
    ["self-hosted", "passband-ci", "aks"],
    "passband-ci",
    ["self-hosted", "linux"],
    "${{ vars.RUNNER }}",
    ["ubuntu-latest", "passband-ci"],
    "ubuntu-latest",
    "ubuntu-24.04",
  ]) {
    assert.notEqual(unavailable({ "runs-on": runsOn }), null, `runs-on ${JSON.stringify(runsOn)} is rejected`);
  }
  assert.equal(unavailable({ "runs-on": ["self-hosted", "aks"] }) !== null, true, "the deleted Azure scale set is rejected");
  assert.equal(unavailable({ "runs-on": "onprem" }), null);
});

// LC-EST-IMAGE-PUBLISH acceptance (GCP): the publish job signs in to the
// estate registry (Google Artifact Registry repo `loop-closer`, the repository
// variable ESTATE_REGISTRY) as service account loop-closer-publish through
// GitHub OIDC and Workload Identity Federation: the provider accepts only this
// repository, refs/heads/main and the workflow named `estate-image`, and the
// account holds Artifact Registry writer on that repository only. Only a
// short-lived access token is minted; no key, no credential file and no
// repository secret. ci.yml's estate-image-inputs job is its pull-request dry
// run (policy main-stays-green): it checks the same inputs with
// .github/scripts/estate-registry-inputs.mjs against a local stand-in registry.
const SCRIPT_REL = ".github/scripts/estate-registry-inputs.mjs";
const SCRIPT = join(repoRoot, SCRIPT_REL);
const PUBLISH_VARS = ["ESTATE_REGISTRY", "GCP_WORKLOAD_IDENTITY_PROVIDER", "GCP_PUBLISH_SERVICE_ACCOUNT"];

function runScript(mode: string, env: Record<string, string | undefined>): Promise<{ status: number | null; output: string }> {
  const base: Record<string, string> = { PATH: String(process.env["PATH"]), REGISTRY_RETRY_DELAY_MS: "10" };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) base[k] = v;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, mode], { cwd: repoRoot, env: base });
    let output = "";
    child.stdout.on("data", (c) => (output += c));
    child.stderr.on("data", (c) => (output += c));
    child.on("close", (status) => resolve({ status, output }));
  });
}

/** A stand-in registry answering GET /v2/ with `status`. */
async function fakeRegistry(status: number): Promise<{ host: string; hits: () => number; close(): Promise<void> }> {
  let hits = 0;
  const server = createServer((req, res) => {
    if (req.url === "/v2/") hits++;
    res.writeHead(req.url === "/v2/" ? status : 404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { host: `127.0.0.1:${port}`, hits: () => hits, close: () => new Promise((r) => server.close(() => r())) };
}

function inputsEnv(registry: string): Record<string, string> {
  return {
    ESTATE_REGISTRY: registry,
    GCP_WORKLOAD_IDENTITY_PROVIDER: "projects/123/locations/global/workloadIdentityPools/loop-closer-github/providers/loop-closer-publish",
    GCP_PUBLISH_SERVICE_ACCOUNT: "loop-closer-publish@example-project.iam.gserviceaccount.com",
  };
}

test("the publish job signs in through Workload Identity, keeps main's pushed-digest record and a final registry logout", () => {
  const text = readFileSync(join(WORKFLOWS, "estate-image.yml"), "utf8");
  assert.ok(!/\bsecrets\./.test(text), "the estate image workflow reads no repository secret");
  assert.ok(!/secrets\s*:\s*inherit/.test(text), "the workflow never inherits secrets");
  const job = (load("estate-image.yml")["jobs"] as Obj)["publish"] as Obj;
  assert.deepEqual(job["permissions"], { contents: "read", "id-token": "write" }, "OIDC for Workload Identity; nothing else");
  const steps = job["steps"] as Obj[];
  const auth = steps.findIndex((s) => String(s["uses"] ?? "").startsWith("google-github-actions/auth@"));
  assert.ok(auth >= 0, "the job becomes the publish identity with google-github-actions/auth");
  assert.deepEqual(steps[auth]!["with"], {
    workload_identity_provider: "${{ vars.GCP_WORKLOAD_IDENTITY_PROVIDER }}",
    service_account: "${{ vars.GCP_PUBLISH_SERVICE_ACCOUNT }}",
    token_format: "access_token",
    create_credentials_file: false,
  });
  const login = steps.findIndex((s) => /docker login --username oauth2accesstoken --password-stdin/.test(String(s["run"] ?? "")));
  assert.ok(login > auth, "the registry login uses the minted access token");
  assert.equal((steps[login]!["env"] as Obj)["ACCESS_TOKEN"], `\${{ steps.${steps[auth]!["id"]}.outputs.access_token }}`);
  assert.doesNotMatch(String(steps[login]!["run"]), /\$\{\{/, "the token reaches docker on stdin, never interpolated");
  // The push runs through the bounded registry retry (LC-EST-PUBLISH-BOUNDED-WAIT).
  const push = steps.findIndex((s) => s["id"] === "push");
  const build = steps.findIndex((s) => String(s["uses"] ?? "").startsWith("docker/build-push-action@"));
  const record = steps.findIndex((s) => s["name"] === "Record pushed digest");
  const logout = steps.findIndex((s) => String(s["run"] ?? "").startsWith("docker logout"));
  assert.ok(build > login && push > build && record > push && logout > record, "sign in, build, push, record digest, then logout");
  assert.equal((steps[build]!["with"] as Obj)["tags"], "${{ vars.ESTATE_REGISTRY }}/loopcloser:sha-${{ github.sha }}");
  assert.match(String(steps[push]!["run"]), /estate-registry-retry\.mjs push/);
  assert.deepEqual(steps[record]!["env"], { DIGEST: "${{ steps.push.outputs.digest }}", IMAGE: "${{ vars.ESTATE_REGISTRY }}/loopcloser" });
  assert.equal(steps[logout]!["if"], "always()");
  assert.equal(logout, steps.length - 1, "the logout is the last step");
});

test("the pull-request dry run checks every publish input and fails naming the missing one", async () => {
  const ci = load("ci.yml");
  assert.ok("pull_request" in (ci["on"] as Obj) && !("pull_request_target" in (ci["on"] as Obj)), "ci.yml runs on plain pull_request");
  const job = (ci["jobs"] as Obj)["estate-image-inputs"] as Obj;
  assert.ok(job, "ci.yml has the estate-image-inputs job");
  assert.equal(job["if"], undefined, "it runs on every event, pull requests included");
  assert.deepEqual(job["permissions"], { contents: "read" }, "a pull request mints no OIDC token: it reads no credential");
  const step = ((job["steps"] ?? []) as Obj[]).find((s) => String(s["run"] ?? "").trim() === `node ${SCRIPT_REL} check`);
  assert.ok(step, `the job runs \`node ${SCRIPT_REL} check\``);
  assert.deepEqual(step["env"], Object.fromEntries(PUBLISH_VARS.map((v) => [v, `\${{ vars.${v} }}`])));

  const GOOD = "us-east1-docker.pkg.dev/example-project/loop-closer";
  for (const [status, passes, attempts] of [[200, true, 1], [401, true, 1], [404, false, 1], [503, false, 3]] as const) {
    const reg = await fakeRegistry(status);
    try {
      const r = await runScript("check", { ...inputsEnv(GOOD), REGISTRY_ENDPOINT: `http://${reg.host}` });
      assert.equal(r.status, passes ? 0 : 1, `registry answering ${status}: ${r.output}`);
      if (!passes) assert.match(r.output, new RegExp(`::error::ESTATE_REGISTRY host us-east1-docker.pkg.dev does not answer the registry API: HTTP ${status}`));
      assert.equal(reg.hits(), attempts, `GET /v2/ attempts for ${status}`);
    } finally {
      await reg.close();
    }
  }

  for (const missing of PUBLISH_VARS) {
    const env = inputsEnv(GOOD);
    delete env[missing];
    const r = await runScript("check", env);
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, new RegExp(`::error::${missing} is not set`));
  }
  for (const [name, bad] of [
    ["ESTATE_REGISTRY", "noncelogicci.azurecr.io"],
    ["GCP_WORKLOAD_IDENTITY_PROVIDER", "projects/123/providers/x"],
    ["GCP_PUBLISH_SERVICE_ACCOUNT", "someone@example.com"],
  ] as const) {
    const env = { ...inputsEnv(GOOD), [name]: bad };
    const r = await runScript("check", env);
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, new RegExp(`::error::${name} is not of the form`));
  }
});
// LC-EST-BASE-FROM-ACR acceptance: the publish pulled node:24-bookworm-slim
// anonymously from registry-1.docker.io and got 429 Too Many Requests (run
// 44531071209; every aks-ci-01 node shares one egress IP). The Dockerfile
// takes its node base from ARG NODE_IMAGE (default node:24-bookworm-slim) for
// both stages; the publish, already logged in to ESTATE_REGISTRY, builds with
// NODE_IMAGE=<ESTATE_REGISTRY>/node:24-bookworm-slim (the estate ACR cache rule
// for node), while ci's estate-image-dry-run, holding no registry credential,
// keeps the default. Rule: policies/placement-defaults.yaml#estate.
const DEFAULT_NODE_IMAGE = "node:24-bookworm-slim";

/** The build-args of a build-push step as NAME -> value. */
function buildArgs(step: Obj): Map<string, string> {
  const raw = (step["with"] as Obj | undefined)?.["build-args"];
  const out = new Map<string, string>();
  if (raw === undefined) return out;
  for (const line of String(raw).split("\n").map((l) => l.trim()).filter(Boolean)) {
    const eq = line.indexOf("=");
    assert.ok(eq > 0, `build-arg ${line} is NAME=value`);
    out.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return out;
}

function buildPushStep(job: Obj): Obj {
  const steps = (job["steps"] ?? []) as Obj[];
  const found = steps.filter((s) => String(s["uses"] ?? "").startsWith("docker/build-push-action@"));
  assert.equal(found.length, 1, "the job has exactly one build-push step");
  return found[0]!;
}

test("the publish builds with NODE_IMAGE set to the ESTATE_REGISTRY node image and the dry run uses the Dockerfile default", () => {
  // Every FROM in the Dockerfile is the NODE_IMAGE arg, declared before the
  // first FROM with the Docker Hub default.
  const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
  const lines = dockerfile.split("\n");
  const froms = lines.map((l, i) => [l, i] as const).filter(([l]) => /^FROM\s/i.test(l));
  assert.equal(froms.length, 2, "build and runtime stages");
  const argIdx = lines.findIndex((l) => l.trim() === `ARG NODE_IMAGE=${DEFAULT_NODE_IMAGE}`);
  assert.ok(argIdx >= 0 && argIdx < froms[0]![1], `ARG NODE_IMAGE=${DEFAULT_NODE_IMAGE} precedes the first FROM`);
  for (const [l] of froms) {
    assert.match(l, /^FROM \$\{NODE_IMAGE\}( AS \w+)?$/, `${l} uses NODE_IMAGE`);
  }

  // The publish: base from the estate registry cache, already logged in.
  const publish = (load("estate-image.yml")["jobs"] as Obj)["publish"] as Obj;
  const args = buildArgs(buildPushStep(publish));
  assert.equal(args.get("NODE_IMAGE"), `\${{ vars.ESTATE_REGISTRY }}/${DEFAULT_NODE_IMAGE}`);
  assert.doesNotMatch(args.get("NODE_IMAGE")!, /docker\.io/);

  // The pull-request dry run holds no registry credential: no NODE_IMAGE
  // override, so it builds from the Dockerfile default.
  const dry = (load("ci.yml")["jobs"] as Obj)["estate-image-dry-run"] as Obj;
  assert.ok(!buildArgs(buildPushStep(dry)).has("NODE_IMAGE"), "the dry run keeps the Dockerfile default");
  assert.ok(!/ESTATE_REGISTRY|secrets\./.test(JSON.stringify(dry)), "the dry run reads no registry variable or secret");
});

test("a publish that resolves the node base from Docker Hub is caught", () => {
  for (const raw of [undefined, "NODE_IMAGE=node:24-bookworm-slim", "NODE_IMAGE=docker.io/library/node:24-bookworm-slim", "OTHER=x"]) {
    const step = { uses: "docker/build-push-action@v6", with: raw === undefined ? {} : { "build-args": raw } };
    assert.notEqual(buildArgs(step).get("NODE_IMAGE"), `\${{ vars.ESTATE_REGISTRY }}/${DEFAULT_NODE_IMAGE}`, `${raw} is rejected`);
  }
});
