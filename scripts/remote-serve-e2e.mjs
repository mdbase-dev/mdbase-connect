#!/usr/bin/env node
// `mdbase serve --remote` against one local stack: the program an app starts to
// reach a collection over the network, without a copy of it on the device.
//
// The current Connect server on PostgreSQL, the native log service and a real
// daemon that has a Private collection, as `app-private-device-local-stack.mjs`
// builds them. The helper is the same binary as the daemon, in a directory of its
// own: it asks for approval, the test approves as the portal would and follows the
// redirect as a browser would, and everything after that goes through the relay to
// the daemon. The test then breaks what a tablet's network and a person can break.
// With `--cloud-copy` the collection is a cloud copy on the real hosted Worker, and
// the computer is off for part of it.
//
//   pnpm build:packages && node scripts/remote-serve-e2e.mjs [--cloud-copy]
//
// Needs Docker, the keychain tools listed in `app-private-device-local-e2e.mjs` and
// `npm ci` in runtime/packages/sdk. `--rebuild` rebuilds the native binaries, which
// are otherwise kept between runs. `--cloud-copy` also needs `openssl` and what
// `apps/editor/scripts/offline-conflict-e2e.mjs` lists for the hosted Worker.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { bundleLocalServer, checkout, e2eRoot, ensureAppRuntime, ensureDesktop, ensureLocalSdk, ensureStack, ensureTools } from "../runtime/packages/sdk/scripts/app-private-device-local-stack.mjs";
import { useRcargo } from "./lib/rcargo.mjs";
import { availableTcpPort, delay, poll } from "./lib/test-runtime.mjs";

const rebuild = process.argv.includes("--rebuild"), cloud = process.argv.includes("--cloud-copy");
// Never the blocking kind: the test is also the network everything here talks through.
const exec = promisify(execFile);
const step = (name) => console.log(`ok - ${name}`);
if (useRcargo()) process.env.MDBASE_E2E_CARGO ??= "rcargo";
const server = await bundleLocalServer();
const stack = ensureStack(server.keys);
const tools = ensureTools(rebuild);
const binary = ensureDesktop(stack, tools.verifier, rebuild);
const { connectOrigin, logOrigin } = stack.config;

const run = join(e2eRoot, "runs", `remote-${new Date().toISOString().replace(/[:.]/g, "-")}`);
mkdirSync(run, { recursive: true, mode: 0o700 });
// Short: the daemon's Unix sockets live under its state directory.
const scratch = await mkdtemp(join(tmpdir(), "mdrs-"));
const cleanup = [];

function child(name, command, args, env, options = {}) {
  const log = createWriteStream(join(run, `${name}.log`), { flags: "a" });
  const process_ = spawn(command, args, { env, cwd: scratch, stdio: ["ignore", "pipe", "pipe"], ...options });
  process_.stderr.pipe(log, { end: false });
  if (options.stdio === undefined) process_.stdout.pipe(log, { end: false });
  const exited = new Promise((done) => process_.once("exit", (code, signal) => done(code ?? signal)));
  const stop = async (signal = "SIGTERM") => {
    if (process_.exitCode === null && process_.signalCode === null) process_.kill(signal);
    await Promise.race([exited, delay(10_000).then(() => process_.kill("SIGKILL"))]);
  };
  cleanup.push(stop);
  return { process: process_, exited, stop };
}

const helpers = new Set();
let up = true, budget = Infinity;
const drop = () => { for (const end of helpers) end(); };
/** Every connection of the helper ends once this much more has been carried. */
const spend = (part) => { if ((budget -= part.length) < 0) { budget = Infinity; drop(); } };
const net = { drop, dropAfter: (bytes) => { budget = bytes; }, dropped: () => budget === Infinity, down: () => { up = false; drop(); }, up: () => { up = true; } };

/** A way to a server, on which the test can take the helper's connections away. The
 * computer uses Connect's address too, so there the helper's are known by what they
 * ask for. */
async function front(port, target, { tls, asksAsApp = /(?:)/ } = {}) {
  const all = new Set();
  const carry = (near) => {
    const far = connect(target, "127.0.0.1");
    const end = () => { near.destroy(); far.destroy(); all.delete(end); helpers.delete(end); };
    all.add(end);
    near.on("data", (part) => {
      if (asksAsApp.test(part.toString("latin1"))) helpers.add(end);
      if (!up && helpers.has(end)) end();
      else far.write(part);
      if (helpers.has(end)) spend(part);
    });
    far.on("data", (part) => { near.write(part); if (helpers.has(end)) spend(part); });
    for (const socket of [near, far]) socket.on("error", end).on("close", end);
  };
  const listener = tls ? createTlsServer(tls, carry) : createServer(carry);
  await new Promise((ready, failed) => { listener.once("error", failed); listener.listen(port, "127.0.0.1", ready); });
  cleanup.push(() => { for (const end of all) end(); listener.close(); });
}
const APP_REQUESTS = /^(GET|POST) \/(v1\/next\/(collections\/[^/]+\/route|relay\/client)|oauth\/token)\b/;

/** The helper as an app runs it: one JSON line each way. */
function helper(args, env) {
  const { process: process_, exited, stop } = child("helper", binary, ["serve", ...args], env, { stdio: ["pipe", "pipe", "pipe"] });
  const events = [], answers = new Map();
  let text = "", id = 0, wake = () => {};
  process_.stdout.on("data", (part) => {
    text += part;
    const lines = text.split("\n");
    text = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      if (message.event) events.push(message);
      else answers.set(message.id, { ...message, part: [...(answers.get(message.id)?.part ?? []), ...(message.part ?? [])] });
    }
    wake();
  });
  const until = async (find, what, limit = 30_000) => {
    const end = Date.now() + limit;
    for (;;) {
      const found = find();
      if (found) return found;
      if (process_.exitCode !== null) throw Error(`the helper ended (${process_.exitCode}) before ${what}`);
      if (Date.now() > end) throw Error(`no ${what} in ${limit} ms; events ${JSON.stringify(events)}`);
      await new Promise((next) => { wake = next; setTimeout(next, 200); });
    }
  };
  const send = (op, fields = {}) => {
    process_.stdin.write(`${JSON.stringify({ id: ++id, op, ...fields })}\n`);
    return id;
  };
  const answer = (n) => until(() => { const a = answers.get(n); return a && ("ok" in a || "error" in a) ? a : null; }, `answer ${n}`);
  return {
    exited, stop, send, answer, events,
    event: (name, limit) => until(() => { const i = events.findIndex((e) => e.event === name); return i < 0 ? null : events.splice(i, 1)[0]; }, `${name} event`, limit),
    ask: async (op, fields) => { const a = await answer(send(op, fields)); if (a.error) throw Object.assign(Error(JSON.stringify(a.error)), a.error); return a.part.length ? a.part : a.ok; },
    end: () => { process_.stdin.end(); return exited; },
  };
}

let failed = true;
try {
  // ---------------------------------------------------------------- the stack
  const name = `remote-serve-e2e-${randomBytes(4).toString("hex")}`, password = randomUUID();
  const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: ["ignore", "pipe", "pipe"] }).trim();
  docker("run", "--rm", "-d", "--name", name, "--tmpfs", "/var/lib/postgresql", "-e", "POSTGRES_USER=mdbase", "-e", "POSTGRES_PASSWORD",
    "-e", "POSTGRES_DB=remote_serve_e2e_test", "-p", "127.0.0.1::5432", "postgres:18-alpine");
  cleanup.push(() => docker("stop", name));
  const databasePort = docker("port", name, "5432/tcp").split(":").pop();
  await poll(() => { docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "mdbase"); return true; }, "PostgreSQL did not start", 300, 250);
  const databaseUrl = `postgres://mdbase:${password}@127.0.0.1:${databasePort}/remote_serve_e2e_test`;
  child("log-service", tools.log, ["--listen", new URL(logOrigin).host, "--backend", "mem", "--public-base", logOrigin], { PATH: process.env.PATH, ...stack.logEnv });
  await poll(async () => (await fetch(`${logOrigin}/health`)).ok, "the log service never answered");
  const inner = await availableTcpPort();
  const connectEnv = { PATH: process.env.PATH, ...stack.serverEnv, PORT: String(inner), DATABASE_URL: databaseUrl };
  const authority = join(scratch, "tls.pem");
  let startCloud;
  if (cloud) {
    for (const key of ["HOSTED_SERVICE", "ESCROW_SERVICE", "HOSTED_INTERNAL", "ESCROW_INTERNAL"]) connectEnv[`MDBASE_NEXT_${key}_TOKEN`] = randomBytes(24).toString("hex");
    connectEnv.MDBASE_NEXT_CLOUD_COPY_BOOTSTRAP = "1";
    const { cloudCopyServices } = await import("../apps/editor/scripts/offline-conflict-e2e.mjs");
    const sdkLocal = ensureLocalSdk(stack, tools.verifier, ensureAppRuntime(rebuild));
    startCloud = await cloudCopyServices({ checkout, run, sdkLocal, stack, env: connectEnv, cleanup });
    // Connect names the hosted replica only by a `wss:` address, so it gets a front
    // with a certificate that only the helper is told to trust.
    const key = join(scratch, "tls.key"), port = await availableTcpPort();
    await exec("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost", "-addext", "basicConstraints=critical,CA:FALSE", "-keyout", key, "-out", authority]);
    await front(port, Number(new URL(connectEnv.MDBASE_NEXT_HOSTED_SERVICE_URL).port), { tls: { key: readFileSync(key), cert: readFileSync(authority) } });
    connectEnv.MDBASE_NEXT_HOSTED_CLIENT_URL = `wss://localhost:${port}`;
  }
  child("connect", process.execPath, [server.entry], connectEnv);
  await front(Number(new URL(connectOrigin).port), inner, { asksAsApp: APP_REQUESTS });
  await poll(async () => (await fetch(`${connectOrigin}/health`)).ok, "Connect never answered", 300, 100);
  const pool = new (createRequire(join(checkout, "services/server/package.json"))("pg").Pool)({ connectionString: databaseUrl, max: 2 });
  pool.on("error", () => {});
  cleanup.push(() => pool.end());

  const signedIn = await fetch(`${connectOrigin}/v1/dev/session`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Remote e2e", email: `${name}@example.test` }) });
  const cookie = signedIn.headers.get("set-cookie").split(";")[0], account = (await signedIn.json()).user.id;
  // The development route leaves an account on the old backend; every real sign-up runs this.
  const writer = await pool.connect();
  try { await writer.query("BEGIN"); await server.keys.provisionNewAccountBackend(writer, account, "next"); await writer.query("COMMIT"); } finally { writer.release(); }
  const portal = async (method, path, body) => {
    const reply = await fetch(`${connectOrigin}${path}`, { method, redirect: "manual",
      headers: { cookie, origin: connectOrigin, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    const text = await reply.text();
    if (reply.status >= 400) throw Error(`${method} ${path}: ${reply.status} ${text}`);
    return text.startsWith("{") ? JSON.parse(text) : null;
  };
  step("local Connect, log service and account");

  // ------------------------------------------------- a computer with a collection
  const home = join(scratch, "h"), state = join(scratch, "s"), folder = join(scratch, "notes"), bus = `unix:path=${join(scratch, "bus")}`;
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    XDG_RUNTIME_DIR: join(home, "run"), DBUS_SESSION_BUS_ADDRESS: bus, LANG: "C.UTF-8", MDBASE_CONNECT_HOME: join(scratch, "no-connect"), MDBASE_HOME: state };
  for (const directory of [env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_RUNTIME_DIR]) await mkdir(directory, { recursive: true, mode: 0o700 });
  child("bus", "dbus-daemon", ["--session", "--nofork", `--address=${bus}`], env);
  await poll(() => existsSync(join(scratch, "bus")), "the private session bus never started", 100, 50);
  const keyring = child("keyring", "gnome-keyring-daemon", ["--foreground", "--unlock", "--components=secrets"], env, { stdio: ["pipe", "ignore", "pipe"] });
  keyring.process.stdin.end(randomBytes(32).toString("hex"));
  await exec("gdbus", ["wait", "--session", "--timeout", "14", "org.freedesktop.secrets"], { env });
  const mdbase = async (...args) => { const { stdout: out } = await exec(binary, ["--state-dir", state, "--json", ...args], { env, cwd: scratch }); return out.trim() ? JSON.parse(out) : null; };
  await mkdir(join(folder, "_types"), { recursive: true });
  await mkdir(join(folder, "tasks"));
  await writeFile(join(folder, "mdbase.yaml"), 'spec_version: "0.3.0"\nname: Notes\n');
  await writeFile(join(folder, "_types", "task.md"), ["---", "kind: mdbase.type", "name: task", "version: 1", "schema:", "  dialect: json-schema-2020-12", "  value:",
    "    type: object", "    required: [title]", "    properties:", "      title: { type: string }", "---", ""].join("\n"));
  const note = (n) => `---\ntype: task\ntitle: Task ${n}\n---\nBody ${n}.\n`;
  for (let n = 0; n < 300; n += 1) await writeFile(join(folder, "tasks", `${n}.md`), note(n));
  // Long notes: more than the hosted replica says in one answer, some with most of it in their properties.
  await mkdir(join(folder, "articles"));
  const article = (n) => `---\ntype: task\ntitle: Article ${n}\nsummary: ${"s".repeat(n % 3 ? 200 : 6000)}\n---\n${"Long text. ".repeat(n % 7 ? 1500 : 9000)}\nEnd ${n}.\n`;
  for (let n = 0; n < 150; n += 1) await writeFile(join(folder, "articles", `${n}.md`), article(n));
  const daemon = child("daemon", binary, ["--state-dir", state, "daemon", "run"], env);
  await poll(async () => (await mdbase("daemon", "status")).readiness.ready, "the daemon never became ready", 200, 100);
  await portal("POST", `/v1/pairing-requests/${new URL((await mdbase("account", "sign-in", "--server", connectOrigin)).verification_uri).pathname.split("/").pop()}/approve`, {});
  await poll(async () => { const { account: a } = await mdbase("status"); return a.signed_in && !a.pairing; }, "the computer never signed in", 300, 100);
  const collection = (await mdbase("collection", "add", folder, "--name", "Notes")).id;
  await poll(async () => (await mdbase("collection", "list")).some((c) => c.id === collection && c.state === "ready"), "the collection never became ready", 300, 100);
  const activate = await startCloud?.(collection);
  await mdbase("sync", "enable", collection, "--mode", cloud ? "cloud-copy" : "private", "--yes");
  await activate?.();
  step(`a computer with a ${cloud ? "cloud copy" : "Private collection"}`);

  // ------------------------------------------------------------------ approval
  const callback = `http://127.0.0.1:${await availableTcpPort()}`;
  const manifest = join(scratch, "app.json"), grant = join(scratch, "grant.json");
  writeFileSync(manifest, JSON.stringify({ manifest_version: 1, id: "dev.mdbase.e2e.remote-serve", name: "Remote e2e", platform: "native", distribution: "web",
    homepage: callback, redirect_uris: [`${callback}/approved`],
    requirements: { access: "full_collection", contracts: [], capabilities: { contract_version: 2, required: ["collection.read"], optional: ["records.create", "records.edit", "records.delete"] },
      files: { required: ["list", "read"], optional: ["add", "replace", "move", "delete"], scope: { kind: "collection" } } } }));
  const args = ["--remote", grant, "--app", manifest, "--server", connectOrigin];
  const helperEnv = { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8", ...(cloud ? { SSL_CERT_FILE: authority } : {}) };

  const abandoned = helper(args, helperEnv);
  await abandoned.event("approve");
  await abandoned.end();
  assert.ok(!existsSync(grant));
  step("an app that goes away while approval is waited for takes the helper with it");

  let app = helper(args, helperEnv);
  const page = (await app.event("approve")).url;
  assert.ok(page.startsWith(`${connectOrigin}/oauth/authorize?`));
  await portal("GET", page.slice(connectOrigin.length));
  const request = page.split("request_id=")[1];
  const asked = await portal("GET", `/v1/authorization-requests/${request}`);
  const offered = asked.collections.find((c) => c.id === collection);
  assert.ok(offered, "the collection is offered");
  await portal("POST", `/v1/authorization-requests/${request}/approve`, { collection_id: collection, operations: offered.authorization.operations, file_actions: offered.authorization.file_actions });
  const redirect = await poll(async () => (await portal("GET", `/v1/authorization-requests/${request}/status`)).redirect_uri, "no redirect after approval");
  assert.equal((await fetch(redirect)).status, 200);
  await app.event("ready", 60_000);
  assert.equal((await stat(grant)).mode & 0o077, 0, "the approval is readable by its owner only");
  step(`approved in the browser; connected ${cloud ? "to the hosted replica" : "through the relay"}`);

  // --------------------------------------------------------- reading and writing
  // A cloud copy made a moment ago refuses long queries until its index is built.
  const loaded = await poll(async () => {
    try { return await app.ask("load"); } catch (error) { if (!cloud || error.reason !== "query_budget_exceeded") throw error; return null; }
  }, "every record could never be read", 120, 250);
  assert.equal(loaded.length, 450);
  assert.equal(new Set(loaded.map((r) => r.path)).size, 450, "no record twice");
  for (let n = 0; n < 150; n += 1) assert.equal(loaded.find((r) => r.path === `articles/${n}.md`).document, article(n));
  const first = await app.ask("read", { path: "tasks/7.md" });
  assert.deepEqual(
    await app.ask("links", { of: [{ path: "tasks/7.md", links: ["[[8]]", "[[tasks/9|nine]]", "[[nowhere]]", "words"] }, { path: "new.md", links: ["[[tasks/7]]"] }] }),
    [["tasks/8.md", "tasks/9.md", null, null], ["tasks/7.md"]],
  );
  assert.ok(JSON.stringify(first).includes("Body 7."));
  step("every record and one record read");

  const file = (path) => readFileSync(join(folder, path), "utf8");
  const update = (path, title) => ({ ops: [{ op: "update", path, fields: { title } }] });
  const [written] = await app.ask("write", update("tasks/7.md", "From afar"));
  assert.ok(written?.path === "tasks/7.md" && written.document.includes("From afar"), "a write answers with what it left");
  await poll(() => file("tasks/7.md").includes("From afar"), "the change never reached the computer's file");
  await writeFile(join(folder, "tasks", "8.md"), note("changed on the computer"));
  await poll(async () => { await app.event("changed"); return JSON.stringify(await app.ask("read", { path: "tasks/8.md" })).includes("changed on the computer"); }, "the computer's change was never told", 5);
  step("a change here lands there, and a change there is told here");

  // --------------------------------------------------------------- a bad network
  net.drop();
  assert.ok(JSON.stringify(await app.ask("read", { path: "tasks/7.md" })).includes("From afar"));
  step("a dropped connection is not noticed by the next read");

  net.down();
  assert.equal((await app.event("offline", 60_000)).error.code, "unavailable");
  const mutation = randomUUID();
  const lost = await app.answer(app.send("write", { ...update("tasks/9.md", "Sent twice"), mutation }));
  assert.equal(lost.error?.code, "unavailable");
  net.up();
  await app.event("online", 60_000);
  await app.ask("write", { ...update("tasks/9.md", "Sent twice"), mutation });
  await app.ask("write", update("tasks/9.md", "And then this"));
  await app.ask("write", { ...update("tasks/9.md", "Sent twice"), mutation });
  assert.ok(JSON.stringify(await app.ask("read", { path: "tasks/9.md" })).includes("And then this"));
  step("offline says so and comes back; a write sent again is the same write");

  // ---------------------------------------------------------------- attachments
  const here = (name) => join(scratch, name), sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const refused = async (op, fields) => { const { error } = await app.answer(app.send(op, fields)); assert.ok(error, `${op} should be refused`); return error; };
  // More than one stored part (8 MiB), and a connection cut inside the first.
  const mib = 1024 * 1024, whole = 9 * mib, cut = 2.5 * mib;
  const big = randomBytes(whole + 17), next = randomBytes(5 * mib);
  await writeFile(here("page.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><path id='a'/></svg>");
  await writeFile(here("big.bin"), big);
  await writeFile(here("next.bin"), next);
  const page1 = await app.ask("file_put", { path: "ink/page.svg", from: here("page.svg") });
  assert.equal(page1.revision, sha(readFileSync(here("page.svg"))));
  await poll(() => file("ink/page.svg").includes("id='a'"), "the attachment never reached the computer's folder");
  await writeFile(here("page.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><path id='b'/></svg>");
  assert.ok(await refused("file_put", { path: "ink/page.svg", from: here("page.svg") }), "a new attachment does not replace one");
  const page2 = await app.ask("file_put", { path: "ink/page.svg", from: here("page.svg"), if_revision: page1.revision });
  assert.equal(page2.id, page1.id);
  const conflict = await refused("file_put", { path: "ink/page.svg", from: here("big.bin"), if_revision: page1.revision });
  assert.equal(conflict.code, "conflict", JSON.stringify(conflict));
  await app.ask("file_get", { path: "ink/page.svg", to: here("got.svg") });
  assert.ok(readFileSync(here("got.svg"), "utf8").includes("id='b'"));
  step("an attachment is made, replaced and read; one changed since is not replaced");

  const soon = { path: "ink/soon.svg", from: here("page.svg"), soon: true, mutation: randomUUID() };
  const early = await app.ask("file_put", soon);
  assert.ok(early.pending === true || early.revision, JSON.stringify(early));
  await poll(async () => (await app.ask("file_put", soon)).revision === sha(readFileSync(here("page.svg"))), "the upload was never confirmed");
  step("an upload can be asked about later instead of waited for");

  const upload = { path: "ink/big.bin", from: here("big.bin"), mutation: randomUUID() };
  net.dropAfter(cut);
  const sent = await app.ask("file_put", upload);
  assert.ok(net.dropped(), "the upload was cut");
  assert.equal(sent.revision, sha(big));
  assert.deepEqual(await app.ask("file_put", upload), sent);
  await app.ask("file_put", { path: "ink/big.bin", from: here("next.bin"), if_revision: sent.revision });
  await app.ask("file_put", upload);
  net.dropAfter(cut);
  const got = await app.ask("file_get", { path: "ink/big.bin", to: here("got.bin") });
  assert.ok(net.dropped(), "the download was cut");
  assert.equal(got.revision, sha(next));
  assert.equal(sha(readFileSync(here("got.bin"))), sha(next));
  step("a connection cut inside a transfer is not noticed; an upload sent again is the same upload");

  assert.deepEqual((await app.ask("files", { folder: "ink" })).map((f) => f.path).sort(), ["ink/big.bin", "ink/page.svg", "ink/soon.svg"]);
  assert.equal((await refused("file_get", { path: "ink/none.svg", to: here("none") })).code, "not_found");
  assert.ok(!existsSync(here("none")));
  await app.ask("write", { ops: [{ op: "file_move", from: "ink/big.bin", to: "ink/moved.bin" }] });
  // The note and its picture go together, or neither does.
  await refused("write", { ops: [{ op: "delete", path: "tasks/11.md" }, { op: "file_delete", path: "ink/page.svg", if_revision: page1.revision }] });
  assert.ok(await app.ask("read", { path: "tasks/11.md" }));
  await app.ask("write", { ops: [{ op: "delete", path: "tasks/11.md" }, { op: "file_delete", path: "ink/page.svg", if_revision: page2.revision }] });
  assert.deepEqual((await app.ask("files")).map((f) => f.path).sort(), ["ink/moved.bin", "ink/soon.svg"]);
  await poll(() => !existsSync(join(folder, "ink/page.svg")) && !existsSync(join(folder, "tasks/11.md")) && existsSync(join(folder, "ink/moved.bin")), "the computer's folder never followed");
  step("attachments are listed and moved, and deleted in one write with a record");

  await daemon.stop();
  if (cloud) await app.ask("write", update("tasks/10.md", "While it was off"));
  else await app.event("offline", 90_000);
  let again = child("daemon", binary, ["--state-dir", state, "daemon", "run"], env);
  if (cloud) await poll(() => file("tasks/10.md").includes("While it was off"), "the change never reached the computer's file", 300, 200);
  else await app.event("online", 90_000);
  assert.ok(JSON.stringify(await app.ask("read", { path: "tasks/9.md" })).includes("And then this"));
  step("the computer goes away and comes back");

  const resets = () => app.events.filter((e) => e.event === "changed" && e.reset);
  if (cloud) {
    // Long enough for the hosted replica to be put away. Its cursors end with that.
    await app.ask("sync");
    app.events.length = 0;
    await delay(75_000);
    await app.ask("sync");
    await delay(2_000);
    assert.deepEqual(resets(), []);
    step("a cloud copy that was put away and comes back is not told as a change");
  } else {
    // Nothing changed meanwhile, so nothing has to be read again.
    await delay(3_000);
    assert.deepEqual(resets(), []);
    await again.stop();
    await app.event("offline", 90_000);
    await writeFile(join(folder, "tasks", "12.md"), note("changed while it was off"));
    again = child("daemon", binary, ["--state-dir", state, "daemon", "run"], env);
    await app.event("online", 90_000);
    await poll(() => resets().length || app.events.some((e) => e.event === "changed" && e.paths.includes("tasks/12.md")), "the change made meanwhile was never told", 300, 100);
    assert.ok(JSON.stringify(await app.ask("read", { path: "tasks/12.md" })).includes("changed while it was off"));
    step("a restart is told as a change only when there was one");
  }
  assert.equal(await app.end(), 0);

  app = helper(args, helperEnv);
  await app.event("ready", 60_000);
  step("a second start needs no approval");

  // ----------------------------------------------------------------- access ends
  const grants = (await portal("GET", "/v1/me")).grants;
  await portal("DELETE", `/v1/grants/${grants.find((g) => g.application_name === "Remote e2e").id}`);
  const end = await poll(async () => { const { error } = await app.event("offline", 90_000); return error.code === "unauthenticated" && error; }, "the end of access was never told", 5);
  assert.equal(end.reason, "access_removed");
  assert.equal(await app.exited, 1);
  assert.ok(!existsSync(grant));
  step("removed access ends the helper and its approval");
  await again.stop();
  failed = false;
} finally {
  for (const undo of cleanup.reverse()) await Promise.resolve().then(() => undo()).catch(() => {});
  await rm(scratch, { recursive: true, force: true });
  console.log(failed ? `logs: ${run}` : "passed");
  if (!failed) await rm(run, { recursive: true, force: true });
}
