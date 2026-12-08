/* ============================================================
   CMS end-to-end tests — `npm run test:cms`

   Starts its OWN throwaway stack, runs every check in checks.mjs, then
   stops everything:
     · Postgres  — an in-process PGlite on :55499 with a temp data folder
                   (or TEST_DATABASE_URL, e.g. a CI service container)
     · API       — server/src/index.js on :4199 against that database
     · Site      — Vite dev server on :5599 pointing at that API
   It never uses server/.env's DATABASE_URL: the test database must be on
   localhost, or the run stops before starting anything.

   Optional:
     CMS_E2E_S3=1   also upload a real image, PDF and video to S3 under
                    <CMS_UPLOAD_PREFIX>/<yyyy>/<mm>/e2e-*, publish them and
                    load them on the site. Needs real AWS keys (server/.env).
     CHROME_PATH    Chrome/Chromium binary (defaults per platform).
   ============================================================ */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runChecks } from "./checks.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER = path.join(ROOT, "server");
const PORTS = { db: 55499, api: 4199, site: 5599 };
const API = `http://localhost:${PORTS.api}`;
const SITE = `http://localhost:${PORTS.site}`;
const isWin = process.platform === "win32";

const children = [];
let tmpDb = null;

function start(name, cmd, args, opts = {}) {
  const child = spawn(cmd, args, { cwd: ROOT, shell: isWin, stdio: ["ignore", "pipe", "pipe"], ...opts });
  const log = [];
  const keep = (d) => { log.push(String(d)); if (log.length > 200) log.shift(); };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.log = log;
  child.label = name;
  children.push(child);
  return child;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { shell: isWin, ...opts });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(" ")} exited ${code}:\n${out}`))));
  });
}

async function waitFor(url, label, ms = 60000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { const r = await fetch(url); if (r.status < 500) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${label} did not start at ${url}`);
}

async function waitForPort(port, ms = 60000) {
  const net = await import("node:net");
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const ok = await new Promise((r) => { const s = net.connect(port, "127.0.0.1", () => { s.end(); r(true); }); s.on("error", () => r(false)); });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`database did not start on :${port}`);
}

function stopAll() {
  for (const c of children) {
    if (c.exitCode != null) continue;
    if (isWin) spawn("taskkill", ["/pid", String(c.pid), "/T", "/F"], { stdio: "ignore" });
    else c.kill("SIGTERM");
  }
  if (tmpDb) setTimeout(() => fs.rmSync(tmpDb, { recursive: true, force: true }), 1500);
}

async function main() {
  // ---- database (never the production one)
  let dbUrl = process.env.TEST_DATABASE_URL;
  if (!dbUrl) {
    tmpDb = fs.mkdtempSync(path.join(os.tmpdir(), "cms-e2e-db-"));
    start("db", path.join(ROOT, "node_modules", ".bin", isWin ? "pglite-server.cmd" : "pglite-server"),
      [`--port=${PORTS.db}`, "--max-connections=10", `--db=${tmpDb}`]);
    await waitForPort(PORTS.db);
    dbUrl = `postgresql://postgres:postgres@127.0.0.1:${PORTS.db}/postgres`;
  }
  const host = new URL(dbUrl).hostname;
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    throw new Error(`Refusing to run: the test database must be on localhost, not "${host}".`);
  }

  // Shell env wins over server/.env (dotenv never overrides), so these keep
  // the API on the test database. AWS/SES keys come from server/.env when it
  // exists (needed only for CMS_E2E_S3); otherwise harmless placeholders.
  const env = {
    ...process.env,
    DATABASE_URL: dbUrl,
    PGSSL_INSECURE: "",
    PORT: String(PORTS.api),
    NODE_ENV: "test",
    ALLOWED_ORIGINS: SITE,
  };
  // Without server/.env (e.g. CI) the API still needs these to boot. With it,
  // they must come from .env — a placeholder here would win over the real
  // bucket and send the S3 test to the wrong place.
  if (!fs.existsSync(path.join(SERVER, ".env"))) {
    for (const [k, v] of Object.entries({
      AWS_REGION: "ap-south-1", AWS_STORAGE_BUCKET_NAME: "e2e-placeholder-bucket",
      AWS_ACCESS_KEY_ID: "e2e-placeholder", AWS_SECRET_ACCESS_KEY: "e2e-placeholder",
      SES_FROM_EMAIL: "e2e@example.test", HR_EMAIL: "e2e@example.test", GENERAL_NOTIFY_EMAIL: "e2e@example.test",
    })) env[k] ||= v;
  }

  // ---- API + site
  const api = start("api", "node", ["src/index.js"], { cwd: SERVER, env });
  await waitFor(`${API}/api/content`, "API").catch((e) => { console.error(api.log.join("")); throw e; });
  start("site", path.join(ROOT, "node_modules", ".bin", isWin ? "vite.cmd" : "vite"),
    ["--port", String(PORTS.site), "--strictPort"], { env: { ...env, VITE_API_BASE_URL: API } });
  await waitFor(SITE, "site");

  // ---- accounts (one-time passwords are read from the script's output)
  const otp = async (email, role) => {
    const out = await run("node", ["scripts/create-admin.js", "--email", email, "--name", `E2E ${role}`, "--role", role], { cwd: SERVER, env });
    const m = out.match(/One-time password: (\S+)/);
    if (!m) throw new Error("create-admin printed no password:\n" + out);
    return m[1];
  };
  const accounts = {
    publisher: { email: "e2e-publisher@example.test", otp: await otp("e2e-publisher@example.test", "publisher") },
    editor: { email: "e2e-editor@example.test", otp: await otp("e2e-editor@example.test", "editor") },
  };

  const failed = await runChecks({ API, SITE, ROOT, accounts, s3: process.env.CMS_E2E_S3 === "1" });
  return failed;
}

main()
  .then((failed) => { stopAll(); setTimeout(() => process.exit(failed ? 1 : 0), 2000); })
  .catch((e) => { console.error("\n" + (e.stack || e)); stopAll(); setTimeout(() => process.exit(1), 2000); });
process.on("SIGINT", () => { stopAll(); process.exit(130); });
