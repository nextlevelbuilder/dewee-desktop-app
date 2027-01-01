// Computer Use end to end: a real Gateway, a real Device Broker on a real X11 session with a real
// secret service, and a scripted model. The harness stands in for two parts only: the control
// plane (signed provisioning calls) and the desktop host (the broker's stdin and stdout). The
// person's consent and Stop are the messages the desktop host sends for them.
//
// Usage: ./session.sh --out <dir>   (session.sh gives it a D-Bus session and a secret service)
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { startBroker } from "./lib/broker.mjs";
import { SCREEN, startDesktop } from "./lib/desktop.mjs";
import { colours, palette, removeSecrets } from "./lib/evidence.mjs";
import { startGateway } from "./lib/gateway.mjs";
import { startGtkApp } from "./lib/gtk.mjs";
import { startStubModel } from "./lib/stub-llm.mjs";
import { sleep, stopAll, waitFor } from "./lib/util.mjs";

const { values } = parseArgs({ options: { out: { type: "string" } } });
const out = resolve(values.out ?? "computer-use-e2e-out");
const brokerBinary = process.env.DEWEE_E2E_BROKER_BIN;
if (!brokerBinary) throw new Error("set DEWEE_E2E_BROKER_BIN to a broker built with --features staging-build");
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "cu-e2e-"));

const results = [];
const failed = new Set();
// Everything that must not be in the evidence: relay keys as they are minted, and the Gateway's
// secrets once it runs.
const secrets = [];
/** Runs one check. A check whose `needs` failed is skipped and reported as such. */
async function check(name, body, { needs = [] } = {}) {
  const missing = needs.filter((n) => failed.has(n));
  if (missing.length) {
    failed.add(name);
    results.push({ name, status: "skipped", detail: `needs: ${missing.join(", ")}` });
    console.log(`SKIP ${name} (needs ${missing.join(", ")})`);
    return;
  }
  const started = Date.now();
  try {
    const detail = await body();
    results.push({ name, status: "passed", ms: Date.now() - started, detail });
    console.log(`PASS ${name}${detail ? `: ${detail}` : ""}`);
  } catch (error) {
    failed.add(name);
    results.push({ name, status: "failed", ms: Date.now() - started, detail: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

/** A shortcoming the run observed that is not a failure of the path under test. */
function gap(name, detail) {
  results.push({ name, status: "gap", detail });
  console.log(`GAP  ${name}: ${detail}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const cleanEnv = {
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  HOME: process.env.HOME,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
};

const model = await startStubModel();
let gateway;
let broker;

/** The computer tool's answer as the model read it. */
function toolAnswer(text) {
  const path = /^MEDIA:(\S+)/m.exec(text)?.[1];
  const start = text.indexOf("{");
  let body = null;
  for (let end = text.lastIndexOf("}"); start >= 0 && end > start; end = text.lastIndexOf("}", end - 1)) {
    try {
      body = JSON.parse(text.slice(start, end + 1));
      break;
    } catch {}
  }
  return { path, body, text };
}

const describe = (answer) => answer.text.replace(/\s+/g, " ").slice(0, 400);

const computer = (action, args = {}, extra = {}) => ({ tool: "computer", args: { action, args, ...extra } });

try {
  gateway = await startGateway({ workDir: work, log: `${out}/gateway.log` });
  secrets.push(...gateway.secrets);
  const desktop = await startDesktop({ workDir: work, logDir: out, env: cleanEnv });

  const run = randomBytes(4).toString("hex");
  const member = () => `usr_${randomBytes(16).toString("hex")}`;
  const owner = member();
  const other = member();
  const workspace = { source: "dewee-app", external_workspace_id: `ws_e2e_${run}` };
  let agentKey;
  let agentId;
  let deviceId;
  let tenantId;
  let publicKey;
  let sessionKey = "";
  let turns = 0;

  /** One chat message from Dewee Desktop, answered by the model script `steps`. */
  async function chat(steps, { actor = owner, session = sessionKey } = {}) {
    const name = `t${++turns}`;
    // The Gateway lets an agent act only once it has noted what it is doing, as a real model
    // does when the refusal tells it to.
    const uses = steps.some((s) => typeof s === "function" || s.tool === "computer");
    const note = { tool: "session_tasks", args: { action: "ensure", current_step: "use the person's computer" } };
    const seen = model.script(name, uses ? [note, ...steps] : steps);
    const response = await gateway.provision("workspace-chat", {
      ...workspace,
      actor_user_id: actor,
      agent_key: agentKey,
      message: `[e2e:${name}] use my computer`,
      session_key: session,
      client: "dewee_desktop",
    });
    assert(response.status === 200, `chat answered ${response.status}: ${response.text.slice(0, 300)}`);
    assert(seen.length > 0, "the Gateway never called the model for this message");
    if (actor === owner) sessionKey = response.body.session_key;
    const answers = seen.at(-1).results.map(toolAnswer);
    writeFileSync(
      `${out}/model-${name}.json`,
      JSON.stringify(
        { tools: seen[0].tools, results: seen.at(-1).results, images: seen.at(-1).images.map((i) => i.slice(0, 40)) },
        null,
        2,
      ),
    );
    return { seen, tools: seen[0].tools, answers, images: seen.at(-1).images };
  }

  async function mintRelayKey() {
    const minted = await gateway.provision("computer-use/relay-key", {
      ...workspace,
      actor_user_id: owner,
      device_id: deviceId,
      sign_in_expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    if (minted.body?.api_key?.key) secrets.push(minted.body.api_key.key);
    return minted;
  }

  async function connectBroker() {
    const minted = await mintRelayKey();
    assert(minted.status === 201 || minted.status === 200, `relay key answered ${minted.status}: ${minted.body?.error?.message}`);
    assert(minted.body.ws_url?.startsWith("ws://127.0.0.1:"), `unexpected ws_url ${minted.body.ws_url}`);
    const from = broker.mark();
    broker.send({ type: "connect", ws_url: minted.body.ws_url, relay_key: minted.body.api_key.key, device_id: deviceId });
    await broker.next("the relay to attach", (m) => m.type === "state" && m.relay === "attached", { from });
    return minted.body;
  }

  /** The device's row in the person's own device list, or nothing on a Gateway that counts nothing there. */
  async function deviceRow() {
    const listed = await gateway.provision("workspace-devices", { ...workspace, actor_user_id: owner, client: "dewee_desktop" });
    assert(listed.status === 200, `the device list answered ${listed.status}: ${listed.text.slice(0, 200)}`);
    const row = listed.body.devices.find((d) => d.id === deviceId);
    assert(row, "the attached computer is not in its person's device list");
    return row.control_state ? row : undefined;
  }

  /** While something waits for the person, the Gateway says so on the computer it waits on. */
  async function counted(field) {
    const row = await deviceRow();
    if (!row) return "not counted by this Gateway";
    assert(row[field] === 1, `${field} is ${row[field]} while one waits: ${JSON.stringify(row)}`);
    return "counted on the device row";
  }

  /**
   * One action that needs a new consent: the agent calls it, the person is asked, and answers.
   * `live` says when the grant is there, `waiting` runs while the person has not answered.
   * Returns what the prompt showed.
   */
  async function ask(call, { answer = "allow", folderPath, live, waiting } = {}) {
    const from = broker.mark();
    const turn = await chat([call, { text: "Please approve on your computer." }]);
    const reply = turn.answers.at(-1);
    assert(reply?.body?.code === "approval_required", `expected approval_required, got ${reply ? describe(reply) : "nothing"}`);
    const prompt = await broker.next("a consent prompt", (m) => m.type === "consent_request", { from });
    await waiting?.(prompt);
    broker.send({
      type: "consent",
      request_id: prompt.request_id,
      answer,
      ...(answer === "allow" ? { lifetime_s: 900 } : {}),
      ...(folderPath ? { folder_path: folderPath } : {}),
    });
    if (answer === "allow") {
      const covered = (g) => prompt.actions.every((a) => g?.actions.includes(a));
      await broker.next(
        "the grant to be live",
        (m) => m.type === "state" && (live ? (m.grants ?? []).some((g) => covered(g) && live(g, prompt)) : covered(m.active_grant)),
        { from },
      );
    } else {
      await sleep(1_000);
    }
    return prompt;
  }

  /**
   * Changes the workspace policy the way only a person may: as the owner signed in to the
   * control plane does it, with their session. The Gateway refuses a change while an agent
   * can act on the writer's computer, so Computer Use is stopped there first, as the refusal
   * asks, and resumed afterwards; a change starts a new policy epoch, so no grant would
   * have outlived it anyway. Answers the policy, or the refusal's status.
   */
  async function policyWriter() {
    const minted = await gateway.provision("workspace-session-token", {
      ...workspace,
      actor_user_id: owner,
      scopes: ["customer.workspace_settings.manage"],
    });
    assert(minted.status < 300 && minted.body?.token, `the owner's session answered ${minted.status}`);
    secrets.push(minted.body.token);
    const put = async (change) => {
      const response = await fetch(`${gateway.url}/v1/computer/policy`, {
        method: "PUT",
        headers: { authorization: `Bearer ${minted.body.token}`, "content-type": "application/json" },
        body: JSON.stringify(change),
        signal: AbortSignal.timeout(30_000),
      });
      return { status: response.status, text: await response.text() };
    };
    return async (change, { expect = 200 } = {}) => {
      const stopped = broker.mark();
      broker.send({ type: "stop", scope: "all" });
      await broker.next("the broker to stop", (m) => m.type === "state" && m.stopped, { from: stopped, timeoutMs: 5_000 });
      // The Gateway learns of the stop a moment after the device applies it.
      const deadline = Date.now() + 10_000;
      let answer = await put(change);
      while (answer.status === 409 && Date.now() < deadline) {
        await sleep(100);
        answer = await put(change);
      }
      const resumed = broker.mark();
      broker.send({ type: "resume" });
      await broker.next("the broker to resume", (m) => m.type === "state" && !m.stopped, { from: resumed });
      assert(answer.status === expect, `policy write answered ${answer.status}: ${answer.text.slice(0, 300)}`);
      return answer.status === 200 ? JSON.parse(answer.text) : undefined;
    };
  }

  /** Whether the live grant covers `action`: a Gateway may ask for several in one prompt. */
  const granted = (action) => broker.state.active_grant?.actions.includes(action) ?? false;

  /** A capture, then whatever `then` builds from it, in one turn. */
  function withCapture(then) {
    return [computer("screen.capture", { target: "screen" }), (seen) => then(toolAnswer(seen.last))];
  }

  await check("broker starts on X11 with the OS secret service", async () => {
    broker = startBroker({
      binary: brokerBinary,
      env: { ...desktop.env, XDG_SESSION_TYPE: "x11" },
      log: `${out}/broker.log`,
      transcript: `${out}/broker-ipc.jsonl`,
    });
    broker.send({
      type: "hello",
      build: `app.dewee.desktop.e2e-${run}`,
      platform: "linux",
      data_dir: join(work, "broker"),
      server_switch_on: true,
      device_opt_in: true,
    });
    const ready = await broker.next("ready", (m) => m.type === "ready" || m.type === "error");
    assert(ready.type === "ready", `the broker answered ${JSON.stringify(ready)}`);
    for (const action of ["screen.capture", "pointer.click", "keyboard.type"]) {
      assert(ready.actions.includes(action), `the broker does not offer ${action}`);
    }
    broker.send({ type: "public_key" });
    publicKey = (await broker.next("the install key", (m) => m.type === "public_key" || m.type === "error")).key;
    assert(publicKey?.startsWith("ed25519:"), "no install public key");
    return `broker ${ready.broker_version}, ${ready.actions.length} actions`;
  });

  await check("a workspace, two people and an agent are provisioned", async () => {
    const created = await gateway.provision("workspaces", {
      ...workspace,
      workspace_name: "E2E Computer Use",
      workspace_slug: `e2e-cu-${run}`,
      owner_user_id: owner,
      owner_display_name: "Owner",
    });
    assert(created.status < 300, `workspace answered ${created.status}: ${created.text.slice(0, 300)}`);
    tenantId = created.body.tenant_id ?? created.body.tenant?.id;
    const joined = await gateway.provision(
      "workspace-memberships",
      // A second owner reaches every agent of the workspace, but never another person's computer.
      { ...workspace, user_id: other, display_name: "Second person", role: "owner", membership_revision: 1 },
      { method: "PUT" },
    );
    assert(joined.status < 300, `membership answered ${joined.status}: ${joined.text.slice(0, 300)}`);
    // The name the control plane gives a workspace's first provider.
    const provider = await gateway.provision("workspace-provider", {
      ...workspace,
      actor_user_id: owner,
      provider_name: "default",
      display_name: "Default",
      provider_type: "openai_compat",
      api_base: model.url,
      api_key: "e2e-not-a-secret",
      model: "gpt-4o",
    });
    assert(provider.status === 201, `provider answered ${provider.status}: ${provider.text.slice(0, 300)}`);
    const agent = await gateway.provision("workspace-agents/create", {
      ...workspace,
      actor_user_id: owner,
      name: "Desk helper",
      provider: "default",
      model: "gpt-4o",
    });
    assert(agent.status === 201, `agent answered ${agent.status}: ${agent.text.slice(0, 300)}`);
    agentKey = agent.body.agent.agent_key ?? agent.body.agent.key;
    agentId = agent.body.agent.id;
    assert(agentKey, `no agent key in ${agent.text.slice(0, 300)}`);
  });

  const provisioned = "a workspace, two people and an agent are provisioned";
  const started = "broker starts on X11 with the OS secret service";

  await check(
    "no computer tool without an attached device",
    async () => {
      const turn = await chat([{ text: "hello" }]);
      assert(!turn.tools.includes("computer"), "the tool is offered with no device");
    },
    { needs: [provisioned] },
  );

  await check(
    "enrol, ticket and attach",
    async () => {
      const enroll = () =>
        gateway.provision("computer-use/devices", {
          ...workspace,
          actor_user_id: owner,
          public_key: publicKey,
          platform: "linux",
          broker_version: "0.0.0",
          name: "E2E computer",
        });
      const first = await enroll();
      assert(first.status === 201, `enrol answered ${first.status}: ${first.text.slice(0, 300)}`);
      deviceId = first.body.device.id;
      const again = await enroll();
      assert(again.status === 200 && again.body.device.id === deviceId, "enrolling the same key again made another installation");
      await connectBroker();
      return `installation ${deviceId}`;
    },
    { needs: [started, provisioned] },
  );
  const attached = "enrol, ticket and attach";

  await check(
    "the computer tool is offered to the device's owner only",
    async () => {
      const mine = await chat([{ text: "hello" }]);
      assert(mine.tools.includes("computer"), `not offered; tools: ${mine.tools.join(", ")}`);
      // Another person chats with the same agent: the attached device is not theirs.
      const seen = model.script("other", [{ text: "hello" }]);
      const theirs = await gateway.provision("workspace-chat", {
        ...workspace,
        actor_user_id: other,
        agent_key: agentKey,
        message: "[e2e:other] use their computer",
        session_key: "",
        client: "dewee_desktop",
      });
      assert(theirs.status === 200, `their chat answered ${theirs.status}: ${theirs.text.slice(0, 300)}`);
      assert(seen.length > 0 && seen[0].tools.length > 0, "the Gateway offered their model no tools");
      assert(!seen[0].tools.includes("computer"), "another person is offered the owner's computer");
      return `${mine.tools.length} tools offered to the device's owner, ${seen[0].tools.length} to a second owner, without computer`;
    },
    { needs: [attached] },
  );

  await check(
    "a denied consent grants nothing",
    async () => {
      const prompt = await ask(computer("screen.capture", { target: "screen" }, { reason: "to see the screen" }), { answer: "deny" });
      assert(prompt.reason === "to see the screen", "the prompt does not show the agent's reason");
      assert(prompt.agent_name === "Desk helper", `the prompt names ${prompt.agent_name}`);
      assert(!broker.state.active_grant, "a grant is live after deny");
      const turn = await chat([computer("screen.capture", { target: "screen" }), { text: "ok" }]);
      const reply = turn.answers.at(-1);
      // A Gateway that takes the device's refusal tells the agent at once.
      if (reply.body?.code === "policy_denied" && /declined/.test(reply.body.message)) return "the agent is told at once";
      assert(reply.body?.code === "approval_required", `after deny: ${describe(reply)}`);
      // An older Gateway is told nothing, so it still waits for the answer.
      if (/waiting for the person/.test(reply.body.message)) {
        gap(
          "a refused consent is not told to the agent",
          `after Don't allow the agent is answered "${reply.body.message}" and no new prompt can open in that conversation until the request expires (2 minutes)`,
        );
      }
    },
    { needs: [attached] },
  );

  await check(
    "consent to look is granted over IPC",
    async () => {
      // A new conversation: the refused one still has its request pending.
      sessionKey = "";
      const prompt = await ask(computer("screen.capture", { target: "screen" }));
      assert(prompt.resource === `desktop:${deviceId}`, `resource ${prompt.resource}`);
      // An older Gateway asks only to look; a newer one asks for input in the same prompt.
      assert(["observe", "control"].includes(prompt.mode.access), `access ${prompt.mode.access}`);
      return `${prompt.mode.access}; actions asked: ${prompt.actions.join(", ")}`;
    },
    { needs: [attached] },
  );
  const looked = "consent to look is granted over IPC";

  let capture;
  await check(
    "screenshot: the Gateway stores a real capture of the screen",
    async () => {
      const turn = await chat([computer("screen.capture", { target: "screen" }), { text: "I see it." }]);
      const reply = turn.answers.at(-1);
      assert(reply.body?.status === "succeeded" && reply.path, `capture: ${describe(reply)}`);
      const png = await gateway.readFile(reply.path);
      assert(png.subarray(1, 4).toString() === "PNG", "the capture is not a PNG");
      writeFileSync(`${out}/capture.png`, png);
      const size = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
      assert(size.width === SCREEN.width && size.height === SCREEN.height, `capture is ${size.width}x${size.height}`);
      // A frame that was never drawn has one colour; this screen has a terminal on it.
      assert(colours(png) > 1, "the capture is one flat colour");
      capture = { ...size, png, images: turn.images };
      return `${png.length} bytes, ${size.width}x${size.height}`;
    },
    { needs: [looked] },
  );
  const captured = "screenshot: the Gateway stores a real capture of the screen";

  await check(
    "screenshot: a vision model receives the pixels",
    async () => {
      const dataUrl = (png) => `data:image/png;base64,${png.toString("base64")}`;
      if (capture.images.includes(dataUrl(capture.png))) return "the stored capture, byte for byte, is in the model's request";
      // The other way to see it is the read_image tool the capture result points at.
      const read = await chat([
        computer("screen.capture", { target: "screen" }),
        (seen) => ({ tool: "read_image", args: { path: toolAnswer(seen.last).path } }),
        { text: "ok" },
      ]);
      const own = read.answers[0]?.path;
      if (own && read.images.includes(dataUrl(await gateway.readFile(own)))) {
        return "read_image on the capture's path put the stored capture, byte for byte, in the model's request";
      }
      assert(!capture.images.length, "the model got an image with the capture, but not the stored one");
      throw new Error(
        `the model got only a file path (MEDIA:…), no image, and read_image on that path answered "${read.seen.at(-1).last.replace(/\s+/g, " ").slice(0, 200)}"`,
      );
    },
    { needs: [captured] },
  );

  const MOUSE_REPORT = "\x1b[M";
  // Where to click, in capture pixels, which are screen pixels on a 1280x800 display.
  const centre = async () => {
    const g = await desktop.geometry();
    return { x: g.x + Math.round(g.width / 2), y: g.y + Math.round(g.height / 2) };
  };

  await check(
    "click: a real click lands in the target window",
    async () => {
      const at = await centre();
      const click = (seen) => computer("pointer.click", { capture_id: seen.body.output.capture_id, ...at, button: "left", count: 1 });
      if (!granted("pointer.click")) {
        const from = broker.mark();
        const turn = await chat([...withCapture(click), { text: "Please approve." }]);
        assert(turn.answers.at(-1).body?.code === "approval_required", `first click: ${describe(turn.answers.at(-1))}`);
        const prompt = await broker.next("a consent prompt", (m) => m.type === "consent_request", { from });
        broker.send({ type: "consent", request_id: prompt.request_id, answer: "allow", lifetime_s: 900 });
        await broker.next("the control grant", (m) => m.type === "state" && m.active_grant?.actions.includes("pointer.click"), { from });
      }
      await desktop.blur();
      // The broker takes input only once the person has been quiet for a second.
      await sleep(1_500);
      const done = await chat([...withCapture(click), { text: "Clicked." }]);
      const reply = done.answers.at(-1);
      assert(reply.body?.status === "succeeded", `click: ${describe(reply)}`);
      assert(reply.body.capture && reply.path, "no capture followed the click");
      await waitFor("the target to get the keyboard", () => desktop.focused(), { timeoutMs: 5_000 });
      // The terminal reports a button press as input; Enter hands it over to the file.
      await desktop.x("key", "Return");
      await waitFor("the terminal to report the button press", () => desktop.typed().includes(MOUSE_REPORT), { timeoutMs: 5_000 }).catch(
        () => {
          throw new Error("no button press reached the target window");
        },
      );
      const pointer = await desktop.pointer();
      assert(
        Math.abs(pointer.x - at.x) <= 2 && Math.abs(pointer.y - at.y) <= 2,
        `pointer at ${pointer.x},${pointer.y}, not ${at.x},${at.y}`,
      );
    },
    { needs: [captured] },
  );
  const clicked = "click: a real click lands in the target window";

  const line = "xin chào Dewee, tiếng Việt có dấu 123";
  await check(
    "type: the text arrives in the target window",
    async () => {
      const type = computer("keyboard.type", { text: `${line}\n` });
      // A newer Gateway's first grant already covers typing; an older one asks for it here.
      if (!granted("keyboard.type")) {
        await ask(type);
        await sleep(1_500);
      }
      const turn = await chat([type, { text: "Typed." }]);
      const reply = turn.answers.at(-1);
      assert(reply.body?.status === "succeeded", `type: ${describe(reply)}`);
      await waitFor("the typed line", () => desktop.typed().includes(`${line}\n`), { timeoutMs: 10_000 }).catch(() => {
        throw new Error(`the window received ${JSON.stringify(desktop.typed())}`);
      });
      return JSON.stringify(line);
    },
    { needs: [clicked] },
  );
  const typed = "type: the text arrives in the target window";

  if (!failed.has(typed)) {
    const asked = broker.messages.filter((m) => m.type === "consent_request").map((m) => m.actions);
    if (!asked.some((actions) => actions.includes("pointer.click") && actions.includes("keyboard.type"))) {
      gap(
        "one consent prompt per action type",
        "looking, clicking and typing in one conversation each opened a consent prompt on the device",
      );
    }
  }

  /** Stops with `press`, checks nothing runs after it, then resumes under a new consent. */
  async function stopAndRecover(press) {
    const before = desktop.typed();
    const from = broker.mark();
    await press();
    await broker.next("the broker to stop", (m) => m.type === "state" && m.stopped, { from, timeoutMs: 5_000 });
    assert(!broker.state.active_grant, "a grant is still shown after stop");
    const refused = await chat([computer("keyboard.type", { text: "after stop\n" }), { text: "ok" }]);
    const reply = refused.answers.at(-1);
    assert(reply.body?.status !== "succeeded", `typing ran after stop: ${describe(reply)}`);
    await sleep(1_000);
    assert(desktop.typed() === before, "text reached the window after stop");
    // Deny whatever the refused call asked for, then resume.
    for (const m of broker.messages.slice(from).filter((m) => m.type === "consent_request")) {
      broker.send({ type: "consent", request_id: m.request_id, answer: "deny" });
    }
    const resumed = broker.mark();
    broker.send({ type: "resume" });
    await broker.next("the broker to resume", (m) => m.type === "state" && !m.stopped, { from: resumed });
    // A request the refused call raised stays pending at the Gateway; go on in a new conversation.
    sessionKey = "";
    return reply.body?.code;
  }

  /** After a resume the old grant is dead and a new consent works again. */
  async function typeAgain(text) {
    const type = computer("keyboard.type", { text: `${text}\n` });
    await ask(type);
    await sleep(1_500);
    const turn = await chat([type, { text: "Typed." }]);
    assert(turn.answers.at(-1).body?.status === "succeeded", `typing after resume: ${describe(turn.answers.at(-1))}`);
    await waitFor("the line typed after resume", () => desktop.typed().includes(`${text}\n`), { timeoutMs: 10_000 });
  }

  await check(
    "stop from the app ends control, and resume needs a new consent",
    async () => {
      const code = await stopAndRecover(() => broker.send({ type: "stop", scope: "all" }));
      await typeAgain("sau khi tiep tuc");
      return `refused with ${code}`;
    },
    { needs: [typed] },
  );

  await check(
    "the global stop hotkey ends control",
    async () => {
      const code = await stopAndRecover(() => desktop.x("key", "ctrl+alt+super+period"));
      await typeAgain("sau phim dung");
      return `Ctrl+Alt+Super+Period; refused with ${code}`;
    },
    { needs: [typed] },
  );

  await check(
    "stop during typing cuts the action and reports an unknown outcome",
    async () => {
      // Short lines: each Enter hands a line to the file, so typing can be watched. (The
      // terminal would also cut one line longer than 4095 bytes.)
      const long = `${"dung lai ".repeat(8)}\n`.repeat(130);
      const before = desktop.typed().length;
      const turn = chat([computer("keyboard.type", { text: long }), { text: "ok" }]);
      await waitFor("typing to begin", () => desktop.typed().length > before, { timeoutMs: 30_000, intervalMs: 20 });
      const from = broker.mark();
      const at = Date.now();
      await desktop.x("key", "ctrl+alt+super+period");
      await broker.next("the broker to stop", (m) => m.type === "state" && m.stopped, { from, timeoutMs: 10_000 });
      const took = Date.now() - at;
      const reply = (await turn).answers.at(-1);
      assert(reply.body?.status === "unknown", `expected an unknown outcome: ${describe(reply)}`);
      await desktop.x("key", "Return");
      await sleep(1_000);
      const arrived = desktop.typed().length - before;
      assert(arrived < long.length, `all ${long.length} characters arrived`);
      await sleep(1_000);
      assert(desktop.typed().length - before === arrived, "text kept arriving after stop");
      broker.send({ type: "resume" });
      await broker.next("the broker to resume", (m) => m.type === "state" && !m.stopped, { from });
      return `${reply.body.status} ${reply.body.code ?? ""}; state reported ${took} ms after the key; ${arrived}/${long.length} characters arrived`;
    },
    { needs: [typed] },
  );

  const folder = join(work, "shared-notes");
  const outsideText = `outside-${run}`;
  const inFolder = (grant) => grant.resource.startsWith("folder:");
  const listFiles = computer("files.list", { path: "" });
  const picked = "folder: the person picks one, and nothing outside it is read";

  await check(
    picked,
    async () => {
      mkdirSync(folder);
      writeFileSync(join(folder, "a.txt"), "ghi chú trong thư mục\n");
      writeFileSync(join(work, "outside.txt"), `${outsideText}\n`);
      symlinkSync(join(work, "outside.txt"), join(folder, "link.txt"));
      sessionKey = "";
      let count;
      const prompt = await ask(computer("files.list", { path: "" }, { resource: "folder:pick", reason: "to read the notes" }), {
        folderPath: folder,
        live: inFolder,
        waiting: async () => (count = await counted("pending_access_requests")),
      });
      assert(prompt.resource === "folder:pick", `resource ${prompt.resource}`);
      assert(!prompt.actions.includes("files.write"), `reading asked to write: ${prompt.actions.join(", ")}`);
      const turn = await chat([
        listFiles,
        computer("files.read", { path: "a.txt" }),
        computer("files.read", { path: "link.txt" }),
        computer("files.read", { path: "../outside.txt" }),
        { text: "ok" },
      ]);
      const [listed, read, linked, climbed] = turn.answers.slice(-4);
      assert(listed.body?.status === "succeeded" && listed.text.includes("a.txt"), `list: ${describe(listed)}`);
      assert(read.body?.status === "succeeded" && read.text.includes("ghi chú trong thư mục"), `read: ${describe(read)}`);
      for (const refused of [linked, climbed]) {
        assert(refused.body?.status !== "succeeded" && !refused.text.includes(outsideText), `read outside: ${describe(refused)}`);
      }
      assert(!turn.answers.some((a) => a.text.includes(folder)), "the agent is told the folder's path on the device");
      return `a link out refused ${linked.body?.code}, ../ refused ${climbed.body?.code}; the waiting request was ${count}`;
    },
    { needs: [looked] },
  );

  await check(
    "folder: every write waits for the person's approval on the device",
    async () => {
      const write = (path) =>
        computer("files.write", { path, mode: "create", content_base64: Buffer.from(`ghi ${path}\n`).toString("base64") });
      // Reading was granted; writing asks the person again.
      const consent = await ask(write("refused.txt"), { live: inFolder });
      assert(consent.actions.includes("files.write"), `asked: ${consent.actions.join(", ")}`);
      let count;
      async function decide(path, answer) {
        const from = broker.mark();
        const turn = await chat([write(path), { text: "Please approve." }]);
        const reply = turn.answers.at(-1);
        assert(reply.body?.code === "approval_required", `write ${path}: ${describe(reply)}`);
        const prompt = await broker.next("an approval prompt", (m) => m.type === "approval_request", { from });
        assert(prompt.action === "files.write" && prompt.preview?.path === path, `prompt ${JSON.stringify(prompt)}`);
        assert(!existsSync(join(folder, path)), `${path} was written before the person answered`);
        count ??= await counted("pending_approvals");
        broker.send({ type: "approval", approval_id: prompt.approval_id, answer });
        await sleep(1_500);
      }
      await decide("refused.txt", "deny");
      const after = broker.mark();
      const denied = (await chat([write("refused.txt"), { text: "ok" }])).answers.at(-1);
      assert(denied.body?.status !== "succeeded", `a denied write ran: ${describe(denied)}`);
      assert(!existsSync(join(folder, "refused.txt")), "a denied write is on disk");
      // The agent may have asked again; the person still says no.
      await sleep(1_000);
      for (const m of broker.messages.slice(after).filter((m) => m.type === "approval_request")) {
        broker.send({ type: "approval", approval_id: m.approval_id, answer: "deny" });
      }
      await decide("allowed.txt", "allow");
      const done = (await chat([write("allowed.txt"), { text: "ok" }])).answers.at(-1);
      assert(done.body?.status === "succeeded", `approved write: ${describe(done)}`);
      assert(readFileSync(join(folder, "allowed.txt"), "utf8") === "ghi allowed.txt\n", "the file does not hold what was approved");
      return `denied wrote nothing, approved wrote the file; the waiting approval was ${count}`;
    },
    { needs: [picked] },
  );

  await check(
    "ending one grant keeps the others, and the broker refuses it at once",
    async () => {
      // A second grant, of another kind, that must outlive the folder's.
      const onDesktop = (grant) => grant.resource.startsWith("desktop:");
      const look = computer("screen.capture", { target: "screen" });
      if (!(broker.state.grants ?? []).some(onDesktop)) await ask(look, { live: onDesktop });
      const grants = broker.state.grants ?? [];
      const ended = grants.filter(inFolder);
      const kept = grants.filter((g) => !inFolder(g));
      assert(ended.length, `no folder grant is listed: ${JSON.stringify(grants)}`);
      assert(kept.length, `no other grant is listed: ${JSON.stringify(grants)}`);
      for (const grant of ended) {
        const from = broker.mark();
        broker.send({ type: "stop", scope: "grant", grant_id: grant.grant_id });
        await broker.next(
          "the grant to leave the list",
          (m) => m.type === "state" && !(m.grants ?? []).some((g) => g.grant_id === grant.grant_id),
          { from, timeoutMs: 5_000 },
        );
      }
      const left = (broker.state.grants ?? []).map((g) => g.grant_id);
      assert(!broker.state.stopped && kept.every((g) => left.includes(g.grant_id)), "other grants ended with it");
      // The desktop app also revokes it on the Gateway, which this harness does not: the device
      // alone refuses what the Gateway still sends.
      const reply = (await chat([listFiles, { text: "ok" }])).answers.at(-1);
      assert(reply.body?.status !== "succeeded", `a command ran under an ended grant: ${describe(reply)}`);
      const still = (await chat([look, { text: "ok" }])).answers.at(-1);
      assert(still.body?.status === "succeeded", `the kept grant no longer works: ${describe(still)}`);
      return `${ended.length} folder grants ended, ${kept.length} others kept; the next command was refused ${reply.body?.code}`;
    },
    { needs: [picked] },
  );

  await check(
    "elements: a window is read and changed in the background while the person keeps the keyboard",
    async () => {
      const title = "Dewee e2e elements";
      const app = await startGtkApp({ env: desktop.env, log: `${out}/gtk.log`, title, x: 860, y: 40 });
      try {
        // The person is in the terminal, not in the application; one that was just in front is busy.
        await desktop.x("mousemove", "5", "5");
        await desktop.x("windowactivate", "--sync", desktop.window);
        await sleep(2_500);
        sessionKey = "";
        const windows = computer("windows.list");
        await ask(windows);
        const listed = (await chat([windows, { text: "ok" }])).answers.at(-1);
        const window = listed.body?.output?.windows?.find((w) => w.title === title);
        assert(window, `the window is not listed: ${describe(listed)}`);
        const resource = `app:${window.app_id}`;
        const element = (action, args) => computer(action, args, { resource });
        // A search names the element and its window as every later action must name them.
        const first = (seen) => {
          const found = toolAnswer(seen.last).body?.output?.elements?.[0];
          assert(found, `nothing found: ${seen.last.slice(0, 300)}`);
          return { window_id: found.window_id, element_id: found.element_id };
        };
        const prompt = await ask(element("elements.find", { role: "textfield", name: "Title" }), {
          live: (g, p) => g.resource === p.resource,
        });
        assert(prompt.resource === resource && prompt.mode.presence === "background", `asked ${JSON.stringify(prompt)}`);

        const person = async () => ({ focused: await desktop.focused(), pointer: await desktop.pointer(), typed: desktop.typed() });
        const before = await person();
        assert(before.focused, "the person's terminal does not have the keyboard");
        const value = "tiêu đề từ agent";
        const changed = await chat([
          element("elements.find", { role: "textfield", name: "Title" }),
          (seen) => element("elements.set_value", { ...first(seen), value }),
          element("elements.find", { role: "button", name: "Save" }),
          (seen) => element("elements.press", first(seen)),
          { text: "Done." },
        ]);
        const [, set, , pressed] = changed.answers.slice(-4);
        assert(set.body?.status === "succeeded", `set value: ${describe(set)}`);
        assert(pressed.body?.status === "succeeded", `press: ${describe(pressed)}`);
        const state = await app.state();
        assert(state.title === value && state.saved === 1, `the window holds ${JSON.stringify(state)}`);

        let secret;
        const password = await chat([
          element("elements.find", { role: "textfield", name: "Password" }),
          (seen) => {
            secret = first(seen);
            return element("elements.read", secret);
          },
          () => element("elements.set_value", { ...secret, value: "from the agent" }),
          { text: "ok" },
        ]);
        const refused = password.answers.at(-1);
        assert(!password.answers.some((a) => a.text.includes(state.password)), "the agent read the password");
        assert(refused.body?.status !== "succeeded", `the password was set: ${describe(refused)}`);
        assert((await app.state()).password === state.password, "the password changed");

        const after = await person();
        assert(JSON.stringify(after) === JSON.stringify(before), `the person was disturbed: ${JSON.stringify({ before, after })}`);
        return `${window.app_id}: value set and button pressed; the password refused ${refused.body?.code}`;
      } finally {
        await app.close();
      }
    },
    { needs: [looked] },
  );

  const pictured = "elements: a covered window is pictured in the background, under its own consent";
  if (readFileSync(`${out}/broker.log`, "utf8").includes("declaring again without window pictures")) {
    gap(pictured, "this Gateway does not know elements.capture, so the broker did not offer it");
  } else {
    await check(
      pictured,
      async () => {
        const title = "Dewee e2e picture";
        const at = { env: desktop.env, x: 860, y: 40 };
        const apps = [await startGtkApp({ ...at, log: `${out}/gtk-picture.log`, title })];
        try {
          await desktop.x("mousemove", "5", "5");
          await desktop.x("windowactivate", "--sync", desktop.window);
          await sleep(2_500);
          sessionKey = "";
          const windows = computer("windows.list");
          await ask(windows);
          const listed = (await chat([windows, { text: "ok" }])).answers.at(-1);
          const window = listed.body?.output?.windows?.find((w) => w.title === title);
          assert(window, `the window is not listed: ${describe(listed)}`);
          const element = (action, args) => computer(action, args, { resource: `app:${window.app_id}` });
          const search = element("elements.find", { role: "textfield", name: "Title" });
          const covers = (g, p) => g.resource === p.resource && p.actions.every((a) => g.actions.includes(a));
          const looking = await ask(search, { live: covers });
          assert(!looking.actions.includes("elements.capture"), `a search asked for pictures: ${looking.actions}`);
          const found = (await chat([search, { text: "ok" }])).answers.at(-1);
          const windowId = found.body?.output?.elements?.[0]?.window_id;
          assert(windowId, `nothing found: ${describe(found)}`);

          // The grant that only looks at elements takes no picture: the person is asked again.
          const picture = element("elements.capture", { window_id: windowId });
          const asked = await ask(picture, { live: covers });
          assert(asked.actions.includes("elements.capture"), `asked for ${asked.actions}`);

          // Another program's window over it, in a colour of its own.
          apps.push(await startGtkApp({ ...at, log: `${out}/gtk-cover.log`, title: "Dewee e2e cover", role: "cover" }));
          await sleep(1_500);
          const person = async () => ({ focused: await desktop.focused(), pointer: await desktop.pointer(), typed: desktop.typed() });
          const before = await person();
          const reply = (await chat([picture, { text: "I see it." }])).answers.at(-1);
          assert(reply.body?.status === "succeeded" && reply.path, `picture: ${describe(reply)}`);
          assert(!reply.body.output?.capture_id, "a window picture has a capture_id to point into");
          const png = await gateway.readFile(reply.path);
          assert(png.subarray(1, 4).toString() === "PNG", "the picture is not a PNG");
          writeFileSync(`${out}/window-picture.png`, png);
          const seen = palette(png, Infinity);
          assert(seen.size > 1, "the picture is one flat colour");
          assert(!seen.has(0xff8c00), "the picture holds the window that covers it");
          const after = await person();
          assert(JSON.stringify(after) === JSON.stringify(before), `the person was disturbed: ${JSON.stringify({ before, after })}`);
          const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
          return `${window.app_id}: ${size}, none of the covering window's colour; asked again for pictures`;
        } finally {
          for (const app of apps.reverse()) await app.close();
        }
      },
      { needs: [looked] },
    );
  }

  await check(
    "elements: two sessions act on two applications at once",
    async () => {
      const titles = { long: "Dewee e2e long list", short: "Dewee e2e second window" };
      const apps = [];
      const previous = sessionKey;
      try {
        const { env } = desktop;
        apps.push(await startGtkApp({ env, role: "big", log: `${out}/gtk-long.log`, title: titles.long, x: 500, y: 420 }));
        const second = await startGtkApp({ env, log: `${out}/gtk-second.log`, title: titles.short, x: 860, y: 40 });
        apps.push(second);
        await desktop.x("windowactivate", "--sync", desktop.window);
        await sleep(2_500);
        sessionKey = "";
        const windows = computer("windows.list");
        await ask(windows);
        const listed = (await chat([windows, { text: "ok" }])).answers.at(-1);
        const resourceOf = (title) => {
          const window = listed.body?.output?.windows?.find((w) => w.title === title);
          assert(window, `${title} is not listed: ${describe(listed)}`);
          return `app:${window.app_id}`;
        };
        const longApp = resourceOf(titles.long);
        const shortApp = resourceOf(titles.short);
        const find = (resource, args) => computer("elements.find", args, { resource });
        const save = { role: "button", name: "Save" };
        // One agent session for each application, each with its own consent.
        const session = async (call) => {
          sessionKey = "";
          await ask(call, { live: (g, p) => g.resource === p.resource });
          return sessionKey;
        };
        const longSession = await session(find(longApp, {}));
        const shortSession = await session(find(shortApp, save));
        assert(longSession !== shortSession, "the two consents share one session");

        const searched = (await chat([find(shortApp, save), { text: "ok" }], { session: shortSession })).answers.at(-1);
        const found = searched.body?.output?.elements?.[0];
        assert(found, `the Save button was not found: ${describe(searched)}`);

        // The long read is asked for first, and the press only after it: an answer to the press
        // that comes back first means both ran at once.
        let asked;
        const longAsked = new Promise((resolve) => (asked = resolve));
        const finished = [];
        const done = (what) => () => {
          finished.push(what);
          return { text: "ok" };
        };
        const reading = chat(
          [
            () => {
              asked();
              return find(longApp, {});
            },
            done("read"),
          ],
          { session: longSession },
        );
        const press = async () => {
          await longAsked;
          await sleep(100);
          const element = { window_id: found.window_id, element_id: found.element_id };
          return computer("elements.press", element, { resource: shortApp });
        };
        const [read, pressed] = await Promise.all([reading, chat([press, done("press")], { session: shortSession })]);
        const [readAnswer, pressAnswer] = [read.answers.at(-1), pressed.answers.at(-1)];
        assert(readAnswer.body?.status === "succeeded", `the read: ${describe(readAnswer)}`);
        assert(pressAnswer.body?.status === "succeeded", `the press: ${describe(pressAnswer)}`);
        assert((await second.state()).saved === 1, "the press did not land once");
        assert(finished.join() === "press,read", `answered in the order ${finished.join(", ")}: one waited for the other`);
        return "a press asked for after a long read of another application was answered before it";
      } finally {
        sessionKey = previous;
        for (const app of apps) await app.close();
      }
    },
    { needs: [looked] },
  );

  await check(
    "virtual screen: a second installation with its own screen, consent and grants",
    async () => {
      const screen = startBroker({
        binary: brokerBinary,
        args: ["--virtual-session"],
        env: { ...desktop.env, XDG_SESSION_TYPE: "x11" },
        log: `${out}/virtual-broker.log`,
        transcript: `${out}/virtual-broker-ipc.jsonl`,
      });
      let screenId;
      try {
        screen.send({
          type: "hello",
          build: `app.dewee.desktop.e2e-${run}`,
          platform: "linux",
          data_dir: join(work, "broker-virtual"),
          server_switch_on: true,
          device_opt_in: true,
        });
        const ready = await screen.next("the virtual screen's broker", (m) => m.type === "ready" || m.type === "error");
        assert(ready.type === "ready", `it answered ${JSON.stringify(ready)}`);
        screen.send({ type: "public_key" });
        const key = (await screen.next("its install key", (m) => m.type === "public_key" || m.type === "error")).key;
        assert(key && key !== publicKey, "the virtual screen has no install key of its own");
        const enrolled = await gateway.provision("computer-use/devices", {
          ...workspace,
          actor_user_id: owner,
          public_key: key,
          platform: "linux",
          broker_version: "0.0.0",
          name: "E2E virtual screen",
        });
        assert(enrolled.status === 201, `enrol answered ${enrolled.status}: ${enrolled.text.slice(0, 300)}`);
        screenId = enrolled.body.device.id;
        const minted = await gateway.provision("computer-use/relay-key", {
          ...workspace,
          actor_user_id: owner,
          device_id: screenId,
          sign_in_expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
        assert(minted.body?.api_key?.key, `relay key answered ${minted.status}`);
        secrets.push(minted.body.api_key.key);
        screen.send({ type: "connect", ws_url: minted.body.ws_url, relay_key: minted.body.api_key.key, device_id: screenId });
        await screen.next("it to attach", (m) => m.type === "state" && m.relay === "attached");

        sessionKey = "";
        const capture = (extra) => computer("screen.capture", { target: "screen" }, extra);
        const either = (await chat([capture(), { text: "ok" }])).answers.at(-1);
        assert(
          either.body?.code === "invalid_command" && either.text.includes(screenId),
          `with two computers attached: ${describe(either)}`,
        );
        const on = { device_id: screenId };
        const desktopFrom = broker.mark();
        const from = screen.mark();
        const asked = (await chat([capture(on), { text: "Please approve." }])).answers.at(-1);
        assert(asked.body?.code === "approval_required", `first capture: ${describe(asked)}`);
        const prompt = await screen.next("its consent prompt", (m) => m.type === "consent_request", { from });
        assert(prompt.resource === `desktop:${screenId}`, `resource ${prompt.resource}`);
        assert(!broker.messages.slice(desktopFrom).some((m) => m.type === "consent_request"), "the computer's own broker was asked");
        screen.send({ type: "consent", request_id: prompt.request_id, answer: "allow", lifetime_s: 900 });
        await screen.next("its grant", (m) => m.type === "state" && m.active_grant, { from });

        const before = { pointer: await desktop.pointer(), typed: desktop.typed() };
        const taken = await chat([
          capture(on),
          (seen) => computer("pointer.move", { capture_id: toolAnswer(seen.last).body.output.capture_id, x: 640, y: 400 }, on),
          computer("keyboard.type", { text: "only on the virtual screen\n" }, on),
          { text: "ok" },
        ]);
        const [shot, moved, typedThere] = taken.answers.slice(-3);
        assert(shot.body?.status === "succeeded" && shot.path, `capture: ${describe(shot)}`);
        const png = await gateway.readFile(shot.path);
        writeFileSync(`${out}/virtual-capture.png`, png);
        const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
        assert(size === "1280x800", `capture is ${size}`);
        assert(moved.body?.status === "succeeded", `move: ${describe(moved)}`);
        assert(typedThere.body?.status === "succeeded", `type: ${describe(typedThere)}`);
        await sleep(1_000);
        const after = { pointer: await desktop.pointer(), typed: desktop.typed() };
        assert(JSON.stringify(after) === JSON.stringify(before), `input reached the person's screen: ${JSON.stringify({ before, after })}`);

        const stopped = screen.mark();
        screen.send({ type: "stop", scope: "all" });
        await screen.next("it to stop", (m) => m.type === "state" && m.stopped, { from: stopped, timeoutMs: 5_000 });
        assert(!broker.state.stopped, "stopping the virtual screen stopped the computer");
        return `installation ${screenId}, ${size}`;
      } finally {
        await screen.close();
        // One computer again, so later checks need not name it.
        if (screenId) {
          await gateway.provision("computer-use/devices/revoke", { ...workspace, actor_user_id: owner, device_id: screenId });
        }
      }
    },
    { needs: [looked] },
  );

  await check(
    "server switch off detaches the device and hides the tool",
    async () => {
      // A live grant when the switch goes off; an earlier stop will have ended it.
      if (!broker.state.active_grant) await ask(computer("screen.capture", { target: "screen" }));
      const from = broker.mark();
      await gateway.cli(["feature-flags", "set", "computer_use", "--off"]);
      await broker.next("the relay to drop", (m) => m.type === "need_ticket" || (m.type === "state" && m.relay !== "attached"), {
        from,
        timeoutMs: 45_000,
      });
      const minted = await mintRelayKey();
      assert(
        minted.status === 404 && minted.body?.error?.details?.reason === "computer_use_disabled",
        `relay key while off answered ${minted.status}: ${minted.body?.error?.message}`,
      );
      const turn = await chat([computer("screen.capture", { target: "screen" }), { text: "off" }]);
      assert(!turn.tools.includes("computer"), "the tool is still offered");
      assert(!turn.answers.at(-1)?.path, "a capture ran while the switch is off");
    },
    { needs: [looked] },
  );

  await check(
    "server switch on again: the device returns and needs a new consent",
    async () => {
      await gateway.cli(["feature-flags", "set", "computer_use", "--clear"]);
      await connectBroker();
      const turn = await chat([computer("screen.capture", { target: "screen" }), { text: "ok" }]);
      const reply = turn.answers.at(-1);
      assert(reply.body?.code === "approval_required", `the old grant survived the switch: ${describe(reply)}`);
    },
    { needs: ["server switch off detaches the device and hides the tool"] },
  );

  await check(
    "the workspace policy is checked again on the device",
    async () => {
      // An older Gateway has no such command; its CLI prints the help of `computer` instead.
      const shown = (await gateway.cli(["--tenant", tenantId, "computer", "policy", "show"])).stdout;
      if (!/^Preset: /m.test(shown)) {
        gap("workspace computer-use policy", "this Gateway has none, so only the person's consent narrows what runs");
        return "not offered by this Gateway";
      }
      // The switch check left its consent prompt open, and input waits while one is.
      const open = broker.messages.findLast((m) => m.type === "consent_request");
      broker.send({ type: "consent", request_id: open.request_id, answer: "deny" });
      const set = await policyWriter();
      await set({ capabilities: { input: "ask", clipboard_write: "deny" } });
      sessionKey = "";
      const denied = await chat([computer("clipboard.write", { text: "no" }), { text: "ok" }]);
      assert(denied.answers.at(-1).body?.code === "policy_denied", `a denied capability: ${describe(denied.answers.at(-1))}`);

      const text = "sau khi duoc duyet";
      const type = computer("keyboard.type", { text: `${text}\n` });
      const consent = await ask(type);
      assert(!consent.actions.includes("clipboard.write"), `asked for a denied action: ${consent.actions.join(", ")}`);
      await sleep(1_500);
      const before = desktop.typed();
      const from = broker.mark();
      // The typing cut off above left the outcome unknown, so the agent looks before it acts.
      const asked = await chat([computer("screen.capture", { target: "screen" }), type, { text: "Please approve." }]);
      assert(asked.answers.at(-1).body?.code === "approval_required", `typing that asks: ${describe(asked.answers.at(-1))}`);
      const prompt = await broker.next("an approval prompt", (m) => m.type === "approval_request", { from });
      assert(prompt.action === "keyboard.type" && prompt.preview?.text_head === `${text}\n`, `prompt ${JSON.stringify(prompt)}`);
      assert(desktop.typed() === before, "text reached the window before the approval");
      broker.send({ type: "approval", approval_id: prompt.approval_id, answer: "allow" });
      await sleep(1_500);
      const typedNow = await chat([type, { text: "Typed." }]);
      assert(typedNow.answers.at(-1).body?.status === "succeeded", `approved typing: ${describe(typedNow.answers.at(-1))}`);
      await waitFor("the approved line", () => desktop.typed().includes(`${text}\n`), { timeoutMs: 10_000 });
      await set({ capabilities: { input: "default", clipboard_write: "default" } });
      return "denied refused, asked typed only after the device's approval";
    },
    { needs: ["server switch on again: the device returns and needs a new consent"] },
  );

  await check(
    "a workspace rule narrows one agent and keeps an application out of the whole desktop",
    async () => {
      // An older Gateway has no such command; its CLI prints the help of `computer` instead.
      const help = (await gateway.cli(["computer", "policy", "rules", "--help"])).stdout;
      if (!/Add a rule to the computer-use policy/.test(help)) {
        gap("workspace computer-use rules", "this Gateway has none");
        return "not offered by this Gateway";
      }
      const set = await policyWriter();
      const rules = async (change) => (await set(change)).rules;
      const refusal = (turn) => turn.answers.at(-1).body;
      const screen = computer("screen.capture", { target: "screen" });
      const list = computer("windows.list");

      let [rule] = await rules({ add_rules: [{ effect: "deny", agent_id: agentId, action: "keyboard.type" }] });
      sessionKey = "";
      const typing = await chat([computer("keyboard.type", { text: "no" }), { text: "ok" }]);
      assert(refusal(typing)?.code === "policy_denied", `typing this agent is denied: ${describe(typing.answers.at(-1))}`);
      await rules({ remove_rules: [rule.id] });

      // Which application the window on screen belongs to, as the device names it.
      await ask(list);
      const listed = await chat([list, { text: "ok" }]);
      const windows = refusal(listed)?.output?.windows;
      assert(windows?.length, `no windows listed: ${JSON.stringify(listed.answers.at(-1))}`);
      const app = windows[0].app_id;

      [rule] = await rules({ add_rules: [{ effect: "deny", resource: `app:${app}` }] });
      sessionKey = "";
      // The device reads the rules before it runs anything under the new epoch.
      await ask(screen);
      const captured = await chat([screen, { text: "ok" }]);
      const refused = refusal(captured);
      assert(refused?.code === "policy_denied", `the screen with the application on it: ${describe(captured.answers.at(-1))}`);
      assert(!/update Dewee Desktop/.test(refused.message ?? ""), "the Gateway refused, not the device");
      const hidden = await chat([list, { text: "ok" }]);
      const left = refusal(hidden)?.output?.windows;
      assert(left && left.every((w) => w.app_id !== app), `the window is still listed: ${JSON.stringify(left)}`);

      await rules({ remove_rules: [rule.id] });
      sessionKey = "";
      await ask(screen);
      const again = await chat([screen, { text: "ok" }]);
      assert(refusal(again)?.status === "succeeded", `without the rule: ${describe(again.answers.at(-1))}`);
      return `typing refused for the agent; ${app} kept out of the screen and the window list`;
    },
    { needs: ["the workspace policy is checked again on the device"] },
  );

  await check(
    "sign-out revokes the relay key and ends device control",
    async () => {
      const minted = await connectBroker();
      const from = broker.mark();
      const revoked = await gateway.provision("computer-use/relay-key/revoke", {
        ...workspace,
        actor_user_id: owner,
        device_id: deviceId,
        api_key_id: minted.api_key.id,
      });
      assert(revoked.status === 200 && revoked.body.revoked, `revoke answered ${revoked.status}: ${revoked.text.slice(0, 200)}`);
      await broker.next("the broker to ask for a ticket", (m) => m.type === "need_ticket", { from });
      const turn = await chat([{ text: "gone" }]);
      assert(!turn.tools.includes("computer"), "the tool is still offered after sign-out");
    },
    { needs: [attached] },
  );

  await check(
    "removing the installation ends it for good",
    async () => {
      await connectBroker();
      const from = broker.mark();
      const removed = await gateway.provision("computer-use/devices/revoke", {
        ...workspace,
        actor_user_id: owner,
        device_id: deviceId,
      });
      assert(removed.status === 200, `removal answered ${removed.status}: ${removed.text.slice(0, 200)}`);
      await broker.next("the relay to drop", (m) => m.type === "need_ticket" || (m.type === "state" && m.relay !== "attached"), { from });
      const minted = await mintRelayKey();
      assert(minted.status === 404, `a key was minted for a removed installation: ${minted.status}`);
    },
    { needs: [attached] },
  );
} catch (error) {
  results.push({ name: "harness", status: "failed", detail: error.stack });
  console.error(error);
} finally {
  await broker?.close();
  await gateway?.close();
  await stopAll();
  await model.close();
  rmSync(work, { recursive: true, force: true });
  const summary = () => writeFileSync(`${out}/summary.json`, `${JSON.stringify(results, null, 2)}\n`);
  summary();
  // Last, also after a failed run: nothing writes any more, and the evidence is kept either way.
  await check("no relay key or Gateway secret in any log or transcript", async () => {
    const found = removeSecrets(out, secrets);
    assert(!found.length, `a secret appeared in ${found.join(", ")}; removed`);
  });
  summary();
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "evidence_checked=true\n");
}

const count = (status) => results.filter((r) => r.status === status).length;
console.log(`\n${count("passed")} passed, ${count("failed")} failed, ${count("skipped")} skipped; evidence in ${out}`);
process.exit(count("failed") || count("skipped") ? 1 : 0);
