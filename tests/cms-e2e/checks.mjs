/* ============================================================
   CMS end-to-end checks — run by run.mjs against a throwaway stack.
   Each check prints PASS/FAIL; runChecks resolves to the failure count.
   ============================================================ */
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";

const H = { "content-type": "application/json", "x-requested-with": "integrum-admin" };
const NEW_PW = "E2E-Test-Passw0rd-Long!";
const CHROME = process.env.CHROME_PATH || {
  win32: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
}[process.platform] || "/usr/bin/google-chrome";

let pass = 0, fail = 0, section = "";
const check = (name, ok, extra = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${section}${name}${extra ? "  — " + extra : ""}`);
};
const group = (name) => { section = ""; console.log(`\n── ${name}`); };

/* A signed-in API client that keeps its own session cookie. */
function client(API) {
  let cookie = "";
  const call = async (method, p, body, { csrf = true } = {}) => {
    const r = await fetch(API + p, {
      method,
      headers: { "content-type": "application/json", ...(csrf ? { "x-requested-with": "integrum-admin" } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = r.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, json };
  };
  call.token = () => cookie.split("=")[1];
  return call;
}

export async function runChecks({ API, SITE, ROOT, accounts, s3 }) {
  const pub = async () => (await (await fetch(API + "/api/content")).json()).content;
  const P = client(API), E = client(API);
  const saveDraft = async (c, key, data) => {
    const cur = await c("GET", `/api/admin/content/${key}`);
    return c("PUT", `/api/admin/content/${key}`, { data, rev: cur.json.doc.draftRev });
  };
  const publish = async (key, data) => {
    const s = await saveDraft(P, key, data);
    if (s.status !== 200) throw new Error(`save ${key}: ${JSON.stringify(s.json)}`);
    const p = await P("POST", `/api/admin/content/${key}/publish`, { rev: s.json.draftRev });
    if (p.status !== 200) throw new Error(`publish ${key}: ${JSON.stringify(p.json)}`);
  };

  /* ---------------- sign-in ---------------- */
  group("Sign-in");
  let r = await P("POST", "/api/admin/auth/login", { email: accounts.publisher.email, password: "wrong-password" });
  check("wrong password rejected", r.status === 401);
  r = await P("POST", "/api/admin/auth/login", { email: "nobody@example.test", password: "x" });
  check("unknown email gets the same message", r.status === 401 && r.json?.error === "Incorrect email or password");
  r = await P("POST", "/api/admin/auth/login", { email: accounts.publisher.email, password: accounts.publisher.otp }, { csrf: false });
  check("sign-in without the CSRF header refused", r.status === 403);
  r = await P("POST", "/api/admin/auth/login", { email: accounts.publisher.email, password: accounts.publisher.otp });
  check("one-time password signs in and forces a change", r.status === 200 && r.json.user.mustChangePassword === true);
  r = await P("GET", "/api/admin/content");
  check("content locked until the password is changed", r.status === 403 && r.json.code === "password_change_required");
  r = await P("POST", "/api/admin/auth/password", { currentPassword: accounts.publisher.otp, newPassword: "short" });
  check("weak new password rejected", r.status === 400);
  r = await P("POST", "/api/admin/auth/password", { currentPassword: accounts.publisher.otp, newPassword: NEW_PW });
  check("password changed", r.status === 200 && r.json.user.mustChangePassword === false);

  /* ---------------- draft, preview privacy, publish ---------------- */
  group("Draft · preview · publish");
  r = await saveDraft(P, "figures", { co2Total: "9,99,999" });
  check("draft saved", r.status === 200);
  check("draft is NOT public", !(await pub()).figures);
  r = await P("GET", "/api/admin/content/preview");
  check("signed-in preview shows the draft", r.json.content.figures?.co2Total === "9,99,999");
  r = await fetch(API + "/api/admin/content/preview", { headers: { "x-requested-with": "integrum-admin" } });
  check("preview refused without a session", r.status === 401);
  const rev1 = (await P("GET", "/api/admin/content/figures")).json.doc.draftRev;
  r = await P("POST", "/api/admin/content/figures/publish", { rev: rev1 - 1 });
  check("publish of a stale revision refused", r.status === 409);
  r = await P("POST", "/api/admin/content/figures/publish", { rev: rev1 });
  check("publish", r.status === 200 && (await pub()).figures?.co2Total === "9,99,999");

  /* ---------------- conflicts, history, restore ---------------- */
  group("Conflicts · history · restore");
  const rev2 = (await P("PUT", "/api/admin/content/figures", { data: { co2Total: "8,88,888" }, rev: rev1 })).json.draftRev;
  r = await P("PUT", "/api/admin/content/figures", { data: { co2Total: "7,77,777" }, rev: rev1 });
  check("second editor saving a stale copy gets a conflict", r.status === 409);
  await P("POST", "/api/admin/content/figures/publish", { rev: rev2 });
  const hist = (await P("GET", "/api/admin/content/figures/history")).json.history;
  check("history lists both publishes", hist.length === 2);
  r = await P("POST", `/api/admin/content/figures/revert/${hist[hist.length - 1].id}`);
  check("restore puts the earlier version live", r.status === 200 && (await pub()).figures.co2Total === "9,99,999");
  await saveDraft(P, "figures", { co2Total: "1" });
  await P("POST", "/api/admin/content/figures/discard");
  r = await P("GET", "/api/admin/content/figures");
  check("discard returns the draft to the live version", r.json.doc.draft.co2Total === "9,99,999");

  /* ---------------- roles ---------------- */
  group("Roles");
  await E("POST", "/api/admin/auth/login", { email: accounts.editor.email, password: accounts.editor.otp });
  r = await E("POST", "/api/admin/auth/password", { currentPassword: accounts.editor.otp, newPassword: NEW_PW });
  check("editor signs in", r.status === 200 && r.json.user.role === "editor");
  r = await saveDraft(E, "spark", { text: { e2e: true } });
  check("editor can save a draft", r.status === 200);
  r = await E("POST", "/api/admin/content/spark/publish", { rev: r.json.draftRev });
  check("editor cannot publish", r.status === 403);
  r = await E("POST", `/api/admin/content/figures/revert/${hist[0].id}`);
  check("editor cannot restore", r.status === 403);
  await P("POST", "/api/admin/content/spark/discard");
  await E("POST", "/api/admin/auth/logout");
  check("signed-out session is rejected", (await E("GET", "/api/admin/auth/me")).status === 401);

  /* ---------------- content validation ---------------- */
  group("Validation");
  r = await saveDraft(P, "site", { socials: [{ href: "javascript:alert(1)" }] });
  check("javascript: link rejected", r.status === 400);
  await P("POST", "/api/admin/content/site/discard");
  const dupCases = { cases: [{ id: "same-address", title: "A" }, { id: "same-address", title: "B" }] };
  r = await saveDraft(P, "cases", dupCases);
  check("duplicate case address can be saved as a draft", r.status === 200);
  r = await P("POST", "/api/admin/content/cases/publish", { rev: r.json.draftRev });
  check("…but the server refuses to publish it", r.status === 400 && /used more than once/.test(r.json.error), r.json?.error);
  r = await saveDraft(P, "articles", { articles: [{ id: "Bad Address!", title: "A" }] });
  r = await P("POST", "/api/admin/content/articles/publish", { rev: r.json.draftRev });
  check("badly formed article address refused at publish", r.status === 400, r.json?.error);
  await P("POST", "/api/admin/content/cases/discard");
  await P("POST", "/api/admin/content/articles/discard");

  /* ---------------- upload rules ---------------- */
  group("Upload rules");
  const presign = (filename, contentType, size) => P("POST", "/api/admin/uploads", { filename, contentType, size });
  check("SVG uploads refused", (await presign("logo.svg", "image/svg+xml", 500)).status === 400);
  check("executable refused", (await presign("x.exe", "application/x-msdownload", 10)).status === 400);
  check("oversize image refused", (await presign("big.png", "image/png", 50 * 1024 * 1024)).status === 400);
  r = await presign("photo.png", "image/png", 1000);
  check("image upload gets a signed URL under the CMS folder", r.status === 200 && /\/cms\/\d{4}\/\d{2}\/photo-[0-9a-f]+\.png$/.test(r.json.publicUrl), r.json?.publicUrl);

  /* ---------------- the site, in a browser ---------------- */
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const errors = [];
  const open = async (p, { ctx = browser, blockApi = false } = {}) => {
    const page = await ctx.newPage();
    await page.setViewport({ width: 1366, height: 900 });
    page.on("pageerror", (e) => errors.push(`${p}: ${e.message}`));
    if (blockApi) { await page.setRequestInterception(true); page.on("request", (q) => (q.url().startsWith(API) ? q.abort() : q.continue())); }
    await page.goto(SITE + p, { waitUntil: "networkidle0", timeout: 60000 });
    return page;
  };
  const text = (page) => page.evaluate(() => document.body.innerText);
  const adminCtx = async () => {
    const ctx = await browser.createBrowserContext();
    await ctx.setCookie({ name: "ie_admin", value: P.token(), domain: "localhost", path: "/api", httpOnly: true });
    return ctx;
  };

  try {
    const probe = await open("/", { blockApi: true });
    const D = await probe.evaluate(async () => {
      const [jobs, cs, ir, fig] = await Promise.all([import("/src/jobs.jsx"), import("/src/casestudy.jsx"), import("/src/ir-data.js"), import("/src/figures.js")]);
      return { roles: jobs.CAREER_ROLES, cases: cs.CASES, docs: ir.IR_DOCS, videos: ir.IR_AV, co2: fig.FIG.co2Total };
    });
    await probe.close();

    group("Site");
    let page = await open("/about");
    check("published figure shows on the page", (await text(page)).includes("9,99,999"));
    await page.close();
    page = await open("/about", { blockApi: true });
    const t = await text(page);
    check("API unreachable → site renders its built-in content", t.length > 2000 && t.includes(D.co2));
    await page.close();

    const role = { ...D.roles[0], id: "e2e-role", role: "E2E Test Role" };
    await publish("careers", { roles: [...D.roles, role] });
    page = await open("/careers");
    check("added open role appears", (await text(page)).includes("E2E Test Role"));
    await page.close();
    await publish("careers", { roles: D.roles });
    page = await open("/careers");
    check("removed open role is gone", !(await text(page)).includes("E2E Test Role"));
    await page.close();

    await publish("cases", { cases: [...D.cases, { ...D.cases[0], id: "e2e-case", title: "E2E test case page." }] });
    page = await open("/case/e2e-case");
    check("new case study page renders at its address", (await text(page)).includes("E2E test case page."));
    await page.close();
    page = await open(`/case/${D.cases[0].id}`);
    check("existing case page still renders", (await text(page)).includes(D.cases[0].title));
    await page.close();
    await publish("cases", { cases: D.cases });

    group("Preview privacy");
    await saveDraft(P, "figures", { co2Total: "1,23,456" });
    let ctx = await adminCtx();
    page = await open("/about?cms-preview", { ctx });
    check("admin preview: yellow bar + draft value", !!(await page.$(".cms-preview-bar")) && (await text(page)).includes("1,23,456"));
    await ctx.close();
    ctx = await browser.createBrowserContext();
    page = await open("/about?cms-preview", { ctx });
    const anon = await text(page);
    check("visitor with ?cms-preview: no bar, live value only", !(await page.$(".cms-preview-bar")) && anon.includes("9,99,999") && !anon.includes("1,23,456"));
    await ctx.close();
    await P("POST", "/api/admin/content/figures/discard");

    group("Investor disclaimers");
    await publish("investors", { docs: D.docs, videos: D.videos });
    page = await open("/investors/offer");
    let gated = 0, shown = 0;
    const tabs = await page.$$eval(".ir-tabs button", (b) => b.length);
    for (let i = 0; i < Math.max(tabs, 1); i++) {
      if (tabs) { await (await page.$$(".ir-tabs button"))[i].click(); await new Promise((x) => setTimeout(x, 300)); }
      const idx = await page.$$eval("a.dl-arrow", (as) => as.map((a, j) => (/Prospectus|Advertisement/i.test(a.getAttribute("aria-label")) ? j : -1)).filter((j) => j >= 0));
      for (const j of idx) {
        gated++;
        for (let k = 0; k < 2; k++) {
          await (await page.$$("a.dl-arrow"))[j].click();
          if (await page.waitForSelector(".irdc-overlay", { timeout: 3000 }).catch(() => null)) {
            shown++;
            await page.keyboard.press("Escape");
            await page.waitForSelector(".irdc-overlay", { hidden: true, timeout: 3000 }).catch(() => {});
          }
        }
      }
    }
    check("DRHP / DAP / advert: disclaimer on every download click", gated >= 3 && shown === gated * 2, `${shown}/${gated * 2}`);
    await page.close();
    page = await open("/investors");
    let plays = 0;
    for (let k = 0; k < 2; k++) {
      await page.evaluate(() => document.querySelector(".ir-av video")?.play().catch(() => {}));
      const dlg = await page.waitForSelector(".irdc-overlay", { timeout: 4000 }).catch(() => null);
      if (dlg && (await page.evaluate(() => document.querySelector(".ir-av video")?.paused))) plays++;
      await page.keyboard.press("Escape");
      await page.waitForSelector(".irdc-overlay", { hidden: true, timeout: 3000 }).catch(() => {});
    }
    check("DRHP video: play paused + disclaimer every time", plays === 2);
    await page.close();

    /* ---------------- admin form: new items get their own address ---------------- */
    group("Admin form · new case address");
    ctx = await adminCtx();
    page = await open("/admin/edit/cases", { ctx });
    await page.waitForSelector("legend button", { timeout: 20000 });
    const openSection = async (label) => {
      for (const b of await page.$$("legend button")) if ((await b.evaluate((e) => e.textContent)).includes(label)) { await b.click(); return true; }
      return false;
    };
    await openSection("Case studies (full pages)");
    const section = async () => {
      for (const fs_ of await page.$$("fieldset.adm-section")) if ((await fs_.evaluate((e) => e.querySelector("legend").textContent)).includes("Case studies (full pages)")) return fs_;
    };
    await (await (await section()).$(".adm-add")).click();
    const fieldIn = async (label) => {
      const row = await page.$(".adm-row.is-open .adm-row-body");
      for (const f of await row.$$(":scope > .adm-group > .adm-field")) {
        if ((await f.evaluate((e) => e.querySelector("label")?.textContent.trim())) === label) return f.$("input, textarea");
      }
    };
    const addr = await fieldIn("Page address");
    check("new case starts with an empty page address (not a copy)", (await addr.evaluate((e) => e.value)) === "");
    await (await fieldIn("Title")).type("Cement Plant Karnataka");
    for (const b of await page.$$("button")) if ((await b.evaluate((e) => e.textContent)) === "Save draft") { await b.click(); break; }
    await page.waitForFunction(() => /Draft saved/.test(document.body.innerText), { timeout: 10000 }).catch(() => {});
    const draft = (await P("GET", "/api/admin/content/cases")).json.doc.draft;
    const ids = draft.cases.map((c) => c.id);
    check("saving fills the address from the title", ids[0] === "cement-plant-karnataka", ids[0]);
    check("no two cases share an address", new Set(ids).size === ids.length);
    check("the form shows the generated address", (await (await fieldIn("Page address")).evaluate((e) => e.value)) === "cement-plant-karnataka");
    // Give it an address another case already uses → publish must be blocked.
    const a2 = await fieldIn("Page address");
    await a2.click({ clickCount: 3 }); await a2.type(D.cases[0].id);
    for (const b of await page.$$("button")) if ((await b.evaluate((e) => e.textContent)) === "Publish") { await b.click(); break; }
    await page.waitForFunction(() => /Fix these before publishing/.test(document.body.innerText), { timeout: 5000 }).catch(() => {});
    const msg = await text(page);
    check("admin blocks publishing a duplicate address", msg.includes("Fix these before publishing") && msg.includes("is already used by"));
    await ctx.close();
    await P("POST", "/api/admin/content/cases/discard");

    /* ---------------- real S3 uploads (opt-in) ---------------- */
    if (s3) await s3Checks({ P, publish, open, text, D, ROOT, SITE });
    else console.log("\n── Real S3 uploads: skipped (set CMS_E2E_S3=1 to run)");

    group("Page errors");
    check("no JavaScript errors on any page", errors.length === 0, errors.slice(0, 3).join(" | "));
  } finally {
    await browser.close();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  return fail;
}

/* Uploads an image, a PDF and a video the way the admin does (signed URL →
   direct PUT), publishes them, and checks they load on the site. Also checks
   the bucket's CORS — without it the admin's browser can't upload at all. */
async function s3Checks({ P, publish, open, text, D, ROOT, SITE }) {
  group("Real S3 uploads");
  const files = {
    image: { name: "e2e-poster.png", type: "image/png",
      body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") },
    pdf: { name: "e2e-document.pdf", type: "application/pdf", body: fs.readFileSync(path.join(ROOT, "public/assets/offer/IEIL-Shareholding-Pattern.pdf")) },
    video: { name: "e2e-video.mp4", type: "video/mp4", body: fs.readFileSync(path.join(ROOT, "public/assets/site-3.mp4")) },
  };
  const urls = {};
  let anyUpload;
  for (const [kind, f] of Object.entries(files)) {
    const r = await P("POST", "/api/admin/uploads", { filename: f.name, contentType: f.type, size: f.body.length });
    if (r.status !== 200) { check(`${kind}: signed upload URL`, false, r.json?.error); continue; }
    anyUpload = r.json.uploadUrl;
    const put = await fetch(r.json.uploadUrl, { method: "PUT", headers: { "content-type": f.type }, body: f.body });
    check(`${kind}: uploaded to S3`, put.ok, put.ok ? "" : `${put.status} ${(await put.text()).slice(0, 160)}`);
    const head = await fetch(r.json.publicUrl, { method: "HEAD" });
    check(`${kind}: publicly readable at its URL`, head.ok && (head.headers.get("content-type") || "").startsWith(f.type), `${head.status} ${r.json.publicUrl}`);
    urls[kind] = r.json.publicUrl;
  }
  if (!urls.pdf || !urls.video) return;

  await publish("investors", {
    docs: [{ sec: "financials", grp: "results", t: "E2E uploaded PDF", fy: "FY27", d: "2026-12-01", url: urls.pdf, size: "27 KB" }, ...D.docs],
    videos: [{ label: "E2E video", src: urls.video, poster: urls.image }],
  });
  let page = await open("/investors/financials");
  const href = await page.$$eval("a.dl-arrow", (as) => as.map((a) => a.href));
  check("published PDF is linked on the site", (await text(page)).includes("E2E uploaded PDF") && href.includes(urls.pdf));
  await page.close();
  page = await open("/investors");
  const media = await page.evaluate(async () => {
    const v = document.querySelector(".ir-av video");
    if (!v) return { error: "no video" };
    if (v.readyState < 1) await new Promise((r) => { v.addEventListener("loadedmetadata", r, { once: true }); setTimeout(r, 15000); });
    const poster = await new Promise((r) => { const i = new Image(); i.onload = () => r(i.naturalWidth); i.onerror = () => r(0); i.src = v.poster; });
    return { src: v.currentSrc, ready: v.readyState, duration: v.duration, poster };
  });
  check("published video loads on the site", media.ready >= 1 && media.duration > 0 && media.src === urls.video, JSON.stringify(media));
  check("published poster image loads on the site", media.poster > 0);
  await page.close();
  await publish("investors", { docs: D.docs, videos: D.videos });

  // Browser uploads from the admin need the bucket to allow PUT from the site.
  // Only the live origins are required; the production bucket should not
  // allow localhost, so the local test site is reported, not checked.
  const corsOk = async (origin) => {
    const pre = await fetch(anyUpload, { method: "OPTIONS", headers: { origin, "access-control-request-method": "PUT", "access-control-request-headers": "content-type" } });
    return { ok: pre.ok && [origin, "*"].includes(pre.headers.get("access-control-allow-origin")), status: pre.status };
  };
  for (const origin of ["https://integrumenergy.in", "https://www.integrumenergy.in"]) {
    const { ok, status } = await corsOk(origin);
    check(`bucket CORS lets the admin upload from ${origin}`, ok, ok ? "" : `preflight ${status} — see DEPLOYMENT.md § 5a step 3`);
  }
  if (!(await corsOk(SITE)).ok) console.log(`   (bucket CORS does not include ${SITE} — expected for the production bucket; browser uploads from the local admin won't work)`);
  console.log("   (test files stay in S3 under cms/…/e2e-*; delete them from the console if wanted)");
}
