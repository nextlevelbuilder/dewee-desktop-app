// The real Gateway, from a local binary (DEWEE_E2E_GATEWAY_BIN) or the published image
// (DEWEE_E2E_GATEWAY_IMAGE), and the signed provisioning calls the control plane makes to it.
// Secrets are generated per run, passed in the environment only and never printed.
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { freePort, start, stop, waitFor } from "./util.mjs";

const run = promisify(execFile);
const CONTRACT = "2026-06-19";

export async function startGateway({ workDir, log }) {
  const binary = process.env.DEWEE_E2E_GATEWAY_BIN;
  const image = process.env.DEWEE_E2E_GATEWAY_IMAGE;
  if (!binary && !image) throw new Error("set DEWEE_E2E_GATEWAY_BIN or DEWEE_E2E_GATEWAY_IMAGE");
  const dsn = process.env.DEWEE_E2E_POSTGRES_DSN;

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const token = randomBytes(24).toString("hex");
  const keyId = `e2e-${randomBytes(4).toString("hex")}`;
  const secret = randomBytes(32).toString("hex");
  const home = `${workDir}/gateway`;
  for (const dir of ["home", "data", "workspace"]) mkdirSync(`${home}/${dir}`, { recursive: true });

  const env = {
    GOCLAW_HOST: "127.0.0.1",
    GOCLAW_PORT: String(port),
    GOCLAW_PUBLIC_URL: url,
    GOCLAW_GATEWAY_TOKEN: token,
    GOCLAW_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    GOCLAW_TELEMETRY_ENABLED: "false",
    GOCLAW_EDITION: "standard",
    GOCLAW_ALLOW_PRIVATE_PROVIDER_URLS: "true",
    ...(dsn ? { GOCLAW_POSTGRES_DSN: dsn } : { GOCLAW_STORAGE_BACKEND: "sqlite" }),
    DEWEE_PROVISIONING_KEY_ID: keyId,
    DEWEE_PROVISIONING_SECRET: secret,
    // The deployment ceiling and the first-party clients switch, as staging sets them.
    DEWEE_COMPUTER_USE_ALLOWED: "1",
    DEWEE_FIRST_PARTY_CLIENTS_ENABLED: "1",
  };

  // Only these variables reach the Gateway: a developer's own GOCLAW_* or DEWEE_* never does.
  const container = `dewee-cu-e2e-${port}`;
  let child;
  let cli;
  let readFile = async (path) => readFileSync(path);
  if (binary) {
    const full = {
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      HOME: `${home}/home`,
      GOCLAW_CONFIG: `${home}/config.json`,
      GOCLAW_DATA_DIR: `${home}/data`,
      GOCLAW_WORKSPACE: `${home}/workspace`,
      ...env,
    };
    if (dsn) {
      const migrations = process.env.DEWEE_E2E_MIGRATIONS_DIR;
      const args = ["migrate", "up", ...(migrations ? ["--migrations-dir", migrations] : [])];
      await run(binary, args, { env: full, maxBuffer: 16 * 1024 * 1024 });
    }
    child = start(binary, [], { env: full, log, cwd: home });
    cli = (args) => run(binary, ["--server", url, ...args], { env: full });
  } else {
    // `-e NAME` alone copies the value from this process, so no secret is in argv.
    const passed = Object.keys(env).flatMap((name) => ["-e", name]);
    child = start("docker", ["run", "--rm", "--name", container, "--network", "host", ...passed, image], {
      env: { ...process.env, ...env },
      log,
    });
    cli = (args) => run("docker", ["exec", container, "/app/dewee", "--server", url, ...args], {});
    // The workspace, captures included, is inside the container.
    readFile = async (path) =>
      (await run("docker", ["exec", container, "cat", path], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 })).stdout;
  }

  await waitFor(
    "the Gateway",
    async () => {
      if (child.exitCode !== null) throw new Error(`the Gateway exited with ${child.exitCode}; see ${log}`);
      return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(2_000) })).ok;
    },
    { timeoutMs: 180_000, intervalMs: 500 },
  );

  /** One signed request, as the control plane sends it. Returns the status and the JSON body. */
  async function provision(path, body, { method = "POST" } = {}) {
    const raw = JSON.stringify(body);
    const route = `/internal/v1/provision/${path}`;
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const hash = createHash("sha256").update(raw).digest("hex");
    const idempotency = `e2e:${randomUUID()}`;
    const signature = createHmac("sha256", secret).update([method, route, hash, timestamp, idempotency, CONTRACT].join("\n")).digest("hex");
    const response = await fetch(url + route, {
      method,
      body: raw,
      headers: {
        "content-type": "application/json",
        "X-Dewee-Provision-Key-Id": keyId,
        "X-Dewee-Provision-Timestamp": timestamp,
        "X-Dewee-Provision-Idempotency-Key": idempotency,
        "X-Dewee-Provision-Body-SHA256": hash,
        "X-Dewee-Contract-Version": CONTRACT,
        "X-Dewee-Provision-Signature": signature,
      },
      signal: AbortSignal.timeout(120_000),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: response.status, body: parsed, text };
  }

  return {
    url,
    provision,
    /** This run's secrets, for the check that none of them reached an output file. */
    secrets: [token, secret, env.GOCLAW_ENCRYPTION_KEY],
    /** A file the Gateway wrote, such as a stored capture. */
    readFile,
    /** The operator's CLI against this Gateway. It reads the token from the environment. */
    cli,
    async close() {
      if (!binary) await run("docker", ["rm", "-f", container]).catch(() => {});
      await stop(child, { graceMs: 15_000 });
    },
  };
}
