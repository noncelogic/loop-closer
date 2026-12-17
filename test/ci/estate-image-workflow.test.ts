// LC-EST-IMAGE-INPUTS-CHECK acceptance: ci.yml's estate-image-inputs job, the
// pull-request dry run of estate-image.yml's main-only publish, checks every
// input the publish job reads (repository variables ESTATE_REGISTRY,
// GCP_WORKLOAD_IDENTITY_PROVIDER and GCP_PUBLISH_SERVICE_ACCOUNT) without
// pushing, and fails with the name of the first missing input. Run
// 44277465574's publish failed on main on absent registry inputs; with this,
// the pull request fails first. The dry run reads no credential: a
// pull-request OIDC token cannot become the publish identity (the Workload
// Identity provider accepts main only).
//
// The publish job's inputs are taken from estate-image.yml itself, so an input
// added there that the dry run does not pass fails here. The real script runs
// against a local stand-in registry.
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
const SCRIPT_REL = ".github/scripts/estate-registry-inputs.mjs";
type Obj = Record<string, any>;

function load(file: string): Obj {
  return parse(readFileSync(join(WORKFLOWS, file), "utf8")) as Obj;
}

/** Every `${{ vars.X }}` / `${{ secrets.X }}` the job reads, as "vars.X" / "secrets.X". */
function contextInputs(job: Obj): Set<string> {
  const found = new Set<string>();
  for (const m of JSON.stringify(job).matchAll(/\$\{\{[^}]*?\b(vars|secrets)\.([A-Za-z0-9_]+)/g)) found.add(`${m[1]}.${m[2]}`);
  return found;
}

/** Runs the dry run step's command with the env the runner would give it. */
function runCheck(command: string, env: Record<string, string>): Promise<{ status: number | null; output: string }> {
  const args = command.trim().split(/\s+/);
  assert.equal(args[0], "node");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args.slice(1), {
      cwd: repoRoot,
      env: { PATH: process.env["PATH"] ?? "", REGISTRY_RETRY_DELAY_MS: "1", ...env },
    });
    let output = "";
    child.stdout.on("data", (c) => (output += c));
    child.stderr.on("data", (c) => (output += c));
    child.on("close", (status) => resolve({ status, output }));
  });
}

test("every input the publish job reads is checked by the pull-request dry run, which names the missing input", async () => {
  const publish = (load("estate-image.yml")["jobs"] as Obj)["publish"] as Obj;
  const dry = (load("ci.yml")["jobs"] as Obj)["estate-image-inputs"] as Obj;
  assert.ok(publish && dry, "estate-image.yml has publish and ci.yml has estate-image-inputs");

  const inputs = contextInputs(publish);
  assert.deepEqual([...inputs].filter((i) => i.startsWith("secrets.")), [], "the publish reads no repository secret");
  const vars = [...inputs].map((i) => i.replace(/^vars\./, "")).sort();
  assert.deepEqual(vars, ["ESTATE_REGISTRY", "GCP_PUBLISH_SERVICE_ACCOUNT", "GCP_WORKLOAD_IDENTITY_PROVIDER"], "the publish reads these repository variables");
  assert.deepEqual(contextInputs(dry), new Set(inputs), "the dry run reads exactly the publish's inputs");

  const steps = (dry["steps"] ?? []) as Obj[];
  const check = steps.find((s) => String(s["run"] ?? "").trim() === `node ${SCRIPT_REL} check`);
  assert.ok(check, `the dry run runs \`node ${SCRIPT_REL} check\``);
  for (const v of vars) assert.equal((check["env"] as Obj)[v], `\${{ vars.${v} }}`, `the dry run passes ${v}`);
  assert.deepEqual(dry["permissions"], { contents: "read" }, "no OIDC token, no credential");
  assert.ok(!steps.some((s) => /docker\/(build-push|login)-action@|google-github-actions\/auth@/.test(String(s["uses"] ?? ""))), "the dry run signs in to nothing and pushes nothing");

  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(req.url === "/v2/" ? 401 : 404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const good: Record<string, string> = {
    ESTATE_REGISTRY: "us-east1-docker.pkg.dev/example-project/loop-closer",
    GCP_WORKLOAD_IDENTITY_PROVIDER: "projects/123/locations/global/workloadIdentityPools/loop-closer-github/providers/loop-closer-publish",
    GCP_PUBLISH_SERVICE_ACCOUNT: "loop-closer-publish@example-project.iam.gserviceaccount.com",
    REGISTRY_ENDPOINT: `http://127.0.0.1:${port}`,
  };
  // The inputs in the order the dry run checks them; making one missing (and
  // every later one with it) fails with exactly one error, naming it.
  const order = ["ESTATE_REGISTRY", "GCP_WORKLOAD_IDENTITY_PROVIDER", "GCP_PUBLISH_SERVICE_ACCOUNT"];
  try {
    for (let k = 0; k <= order.length; k++) {
      const env = { ...good };
      for (const m of order.slice(k)) delete env[m];
      requests.length = 0;
      const r = await runCheck(String(check["run"]), env);
      const errors = r.output.split("\n").filter((l) => l.startsWith("::error::"));
      if (k === order.length) {
        assert.equal(r.status, 0, `every input present: the dry run passes\n${r.output}`);
        assert.deepEqual(errors, []);
        assert.deepEqual(requests, ["GET /v2/"], "the dry run only asks the registry whether it answers");
      } else {
        assert.notEqual(r.status, 0, `${order[k]} missing: the dry run fails\n${r.output}`);
        assert.equal(errors.length, 1, `${order[k]} missing: one error\n${r.output}`);
        assert.match(errors[0]!, new RegExp(`^::error::${order[k]} is not set`));
        assert.deepEqual(requests, [], "nothing is requested before every input is present");
      }
    }
  } finally {
    await new Promise((r) => server.close(() => r(undefined)));
  }
});
