// "Not on the Fame team list" cases, run by test/run.js.
//
// The review tool answers 401 for two reasons: a session that ran out, and
// a real login that is not on the Fame team list (body code
// "not_on_team_list" plus a sentence). The panel used to show both as
// "Session expired - sign in again.", which left a refused editor signing
// in for ever. These cases load the REAL panel code (src/renderer/app.js)
// into a small stand-in for the browser - a fake page, a fake localStorage
// and a scripted fetch that returns real Response objects - and check what
// the editor would see, what stays stored, and how many calls go out.
// No Electron, no DAW, no network.

"use strict";

const path = require("path");
const fs = require("fs");
const os = require("os");
const vm = require("vm");
const http = require("http");
const assert = require("assert");
const core = require("../src/core/mapping");
const { downloadFile } = require("../src/download");

const SRC = path.join(__dirname, "..", "src");
const APP_JS = fs.readFileSync(path.join(SRC, "renderer", "app.js"), "utf8");
const CORE_JS = fs.readFileSync(path.join(SRC, "core", "mapping.js"), "utf8");
const INDEX_HTML = fs.readFileSync(path.join(SRC, "renderer", "index.html"), "utf8");

// The server's own words (the review tool's lib/auth/team-member.ts).
const SENTENCE = "This account is not on the Fame team list. If you work with Fame, ask your manager to add you in the Team Portal.";
const REFUSED = { status: 401, body: JSON.stringify({ error: SENTENCE, code: "not_on_team_list" }) };
const EXPIRED = { status: 401, body: JSON.stringify({ error: "unauthorized" }) };
const EXPIRED_LINE = "Session expired - sign in again.";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- a stand-in page ----------

function fakeEl(tag) {
  const e = {
    tagName: String(tag || "div").toUpperCase(), children: [], className: "", value: "", disabled: false,
    title: "", style: {}, attrs: {}, _text: null, onclick: null,
    appendChild(c) { this.children.push(c); return c; },
    insertBefore(c, ref) { const i = this.children.indexOf(ref); if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
    remove() {},
    addEventListener() {}, removeEventListener() {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    querySelectorAll() { return []; }, querySelector() { return null; },
    scrollIntoView() {}, focus() {}, select() {},
  };
  Object.defineProperty(e, "innerHTML", { get() { return ""; }, set() { this.children = []; this._text = null; } });
  Object.defineProperty(e, "textContent", {
    get() { return this._text != null ? this._text : this.children.map((c) => c.textContent).join(""); },
    set(v) { this._text = String(v); this.children = []; },
  });
  Object.defineProperty(e, "lastChild", { get() { return this.children[this.children.length - 1] || null; } });
  Object.defineProperty(e, "firstChild", { get() { return this.children[0] || null; } });
  return e;
}

// Every element starts with the class it has in the real index.html, so
// "hidden" means what it means in the app.
function seedClasses(byId) {
  const re = /<[a-z0-9]+\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(INDEX_HTML))) {
    const id = /\bid="([^"]+)"/.exec(m[1]);
    const cls = /\bclass="([^"]*)"/.exec(m[1]);
    if (id) { byId[id[1]] = fakeEl("div"); byId[id[1]].className = cls ? cls[1] : ""; }
  }
}

// Start the panel. `api(pathAndQuery, opts)` scripts the review tool and
// `auth(grant, body)` the login service; each returns { status, body }.
function boot(opts) {
  opts = opts || {};
  const byId = {};
  seedClasses(byId);
  const store = new Map();
  if (opts.session) {
    store.set("fame_session", JSON.stringify(Object.assign({
      access_token: "test-access", refresh_token: "test-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 3600, email: "editor@example.com",
    }, opts.session === true ? {} : opts.session)));
  }
  if (opts.recents) store.set("fame_recents", JSON.stringify(opts.recents));

  const calls = { api: [], auth: [], download: [] };
  const timers = new Set();
  const sandbox = {
    console,
    document: {
      title: "",
      getElementById(id) { return byId[id] || (byId[id] = fakeEl("div")); },
      createElement: fakeEl,
      createTextNode(t) { return { textContent: String(t) }; },
      querySelectorAll() { return []; },
    },
    localStorage: {
      getItem(k) { return store.has(k) ? store.get(k) : null; },
      setItem(k, v) { store.set(k, String(v)); },
      removeItem(k) { store.delete(k); },
    },
    setTimeout(fn, ms) { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; },
    clearTimeout(t) { timers.delete(t); clearTimeout(t); },
    fetch(url, o) {
      o = o || {};
      url = String(url);
      let answer;
      if (url.indexOf("https://review.fame.so/api/panel") === 0) {
        const p = url.slice("https://review.fame.so/api/panel".length);
        calls.api.push({ path: p, method: o.method || "GET", authorization: (o.headers || {}).authorization });
        answer = (opts.api && opts.api(p, o)) || { status: 404, body: "{}" };
      } else if (url.indexOf("/auth/v1/token") >= 0) {
        const grant = /grant_type=([a-z_]+)/.exec(url)[1];
        calls.auth.push({ grant });
        answer = (opts.auth && opts.auth(grant, JSON.parse(o.body))) || {
          status: 200,
          body: JSON.stringify({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600, user: { email: "editor@example.com" } }),
        };
      } else {
        return Promise.reject(new Error("unexpected call to " + url));
      }
      return Promise.resolve(new Response(answer.body, { status: answer.status, headers: { "content-type": answer.type || "application/json" } }));
    },
  };
  sandbox.window = sandbox;
  sandbox.window.fame = {
    hands: { status: () => Promise.resolve({ connected: false, capabilities: {}, dawVersion: "", reason: "Pro Tools is not running" }) },
    daw: () => Promise.resolve("protools"),
    selectDaw: (d) => Promise.resolve(d),
    info: () => Promise.resolve({ version: "9.9.9", platform: "darwin", arch: "arm64" }),
    latestVersion: () => Promise.resolve(null),
    fileSize: () => Promise.resolve(0),
    downloadFile: (a) => { calls.download.push(a); return Promise.resolve(opts.download ? opts.download(a) : a.outPath); },
    onNote() {}, onUploadProgress() {}, onUpdate() {},
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(CORE_JS, ctx, { filename: "mapping.js" });
  vm.runInContext(APP_JS, ctx, { filename: "app.js" });

  return {
    ctx, calls,
    el: (id) => ctx.document.getElementById(id),
    status: () => ({ text: byId.status.textContent, kind: byId.status.className }),
    // Which view the editor is looking at.
    view: () => (/\bhidden\b/.test(byId["view-login"].className) ? "main" : "login"),
    session: () => JSON.parse(store.get("fame_session") || "null"),
    close: () => { timers.forEach((t) => clearTimeout(t)); timers.clear(); },
  };
}

// What every refusal must leave behind.
function assertRefused(app, sentence) {
  assert.deepStrictEqual(app.status(), { text: sentence, kind: "error" });
  assert.strictEqual(app.view(), "login", "back on the sign-in view");
  assert.strictEqual(app.session(), null, "the refused token is not kept");
}

module.exports = async function rendererCases(check, OUT, fixture) {
  console.log("not on the Fame team list: reading the 401");
  await check("the rule: only a 401 whose JSON body carries the code is the refusal", () => {
    assert.strictEqual(core.teamRefusal(401, REFUSED.body), SENTENCE);
    assert.strictEqual(core.teamRefusal(401, JSON.stringify({ code: "not_on_team_list", error: "Other words from the server." })), "Other words from the server.");
    // The code with no usable sentence: the built-in one.
    [{ code: "not_on_team_list" }, { code: "not_on_team_list", error: "" }, { code: "not_on_team_list", error: "   " }, { code: "not_on_team_list", error: 42 }].forEach((b) => {
      assert.strictEqual(core.teamRefusal(401, JSON.stringify(b)), core.NOT_ON_TEAM_MESSAGE, JSON.stringify(b));
    });
    assert.strictEqual(core.NOT_ON_TEAM_MESSAGE, SENTENCE);
    // Everything else is "not the refusal".
    [EXPIRED.body, "", null, undefined, "<html>Unauthorized</html>", "null", "[]", "\"not_on_team_list\"", "{\"code\":\"other\",\"error\":\"x\"}", "{\"code\":", "{\"error\":\"not_on_team_list\"}"].forEach((b) => {
      assert.strictEqual(core.teamRefusal(401, b), "", String(b));
    });
    // The same body on any other status is not a refusal either.
    [200, 403, 404, 500].forEach((s) => assert.strictEqual(core.teamRefusal(s, REFUSED.body), "", String(s)));
  });

  console.log("not on the Fame team list: what the editor sees");
  await check("401 with the code on Load: the server's sentence, sign-in view, token gone, nothing asked again", async () => {
    const app = boot({ session: true, recents: [{ slug: "abc-1", name: "ABC 1" }], api: () => REFUSED });
    await wait(40);
    assertRefused(app, SENTENCE);
    assert.deepStrictEqual(app.calls.api.map((c) => c.path), ["/comments?slug=abc-1"]);
    assert.strictEqual(app.calls.auth.length, 0, "never signs in again by itself");
    // ...and it stays that way: no retry, no loop.
    await wait(80);
    assert.strictEqual(app.calls.api.length, 1);
    assert.strictEqual(app.calls.auth.length, 0);
    assertRefused(app, SENTENCE);
    app.close();
  });
  await check("the sentence shown is the server's, whatever it says; with none, the built-in one", async () => {
    const other = "Ask Fame to add this address to the team list.";
    const a = boot({ session: true, recents: [{ slug: "abc-1", name: "ABC 1" }], api: () => ({ status: 401, body: JSON.stringify({ error: other, code: "not_on_team_list" }) }) });
    await wait(40);
    assertRefused(a, other);
    a.close();
    const b = boot({ session: true, recents: [{ slug: "abc-1", name: "ABC 1" }], api: () => ({ status: 401, body: JSON.stringify({ code: "not_on_team_list" }) }) });
    await wait(40);
    assertRefused(b, SENTENCE);
    b.close();
  });
  await check("401 without the code: 'Session expired - sign in again.', exactly as before", async () => {
    const app = boot({ session: true, recents: [{ slug: "abc-1", name: "ABC 1" }], api: () => EXPIRED });
    await wait(40);
    assert.deepStrictEqual(app.status(), { text: EXPIRED_LINE, kind: "error" });
    assert.strictEqual(app.view(), "login");
    assert.strictEqual(app.session(), null);
    assert.strictEqual(app.calls.api.length, 1);
    assert.strictEqual(app.calls.auth.length, 0);
    // An ordinary 401 does not hold the status line: the next message shows.
    app.ctx.setStatus("Signing in…", "");
    assert.strictEqual(app.status().text, "Signing in…");
    app.close();
  });
  await check("401 with an empty or non-JSON body, or another code: 'Session expired', exactly as before", async () => {
    const bodies = ["", "<html><body>401 Unauthorized</body></html>", "null", "[1,2]", "\"not_on_team_list\"", "{\"code\":\"token_expired\",\"error\":\"x\"}", "{\"code\":"];
    for (const body of bodies) {
      const app = boot({ session: true, recents: [{ slug: "abc-1", name: "ABC 1" }], api: () => ({ status: 401, body, type: "text/html" }) });
      await wait(40);
      assert.deepStrictEqual(app.status(), { text: EXPIRED_LINE, kind: "error" }, JSON.stringify(body));
      assert.strictEqual(app.view(), "login", JSON.stringify(body));
      assert.strictEqual(app.session(), null, JSON.stringify(body));
      assert.strictEqual(app.calls.api.length, 1, JSON.stringify(body));
      app.close();
    }
  });
  await check("other answers are untouched: 404 says 'Episode not found', 500 says 'Load failed (500)', both stay signed in", async () => {
    const a = boot({ session: true, recents: [{ slug: "abc-1", name: "ABC 1" }], api: () => ({ status: 404, body: REFUSED.body }) });
    await wait(40);
    assert.deepStrictEqual(a.status(), { text: "Episode not found - check the link.", kind: "error" });
    assert.strictEqual(a.view(), "main");
    assert(a.session());
    a.close();
    const b = boot({ session: true, recents: [{ slug: "abc-1", name: "ABC 1" }], api: () => ({ status: 500, body: "oops", type: "text/plain" }) });
    await wait(40);
    assert.deepStrictEqual(b.status(), { text: "Load failed (500)", kind: "error" });
    assert.strictEqual(b.view(), "main");
    assert(b.session());
    b.close();
  });

  await check("a normal load is untouched: a real episode's comments load and the editor stays signed in", async () => {
    const data = fixture("comments-dms-27-denis-vozian-b1fd7.json");
    const app = boot({
      session: true, recents: [{ slug: data.slug, name: data.name }],
      api: (p) => (p.indexOf("/comments?") === 0 ? { status: 200, body: JSON.stringify(data) } : null),
    });
    await wait(60);
    assert.strictEqual(app.view(), "main");
    assert(app.session());
    assert.strictEqual(app.status().kind, "ok");
    assert(/comments? loaded\.$|no comments yet\.$/.test(app.status().text), app.status().text);
    assert.strictEqual(app.ctx.currentData.slug, data.slug);
    app.close();
  });

  console.log("not on the Fame team list: no loops");
  await check("a token refresh that works, then a refusal: one refresh, one call, the fresh token is not kept", async () => {
    const app = boot({
      session: { expires_at: Math.floor(Date.now() / 1000) - 10 },
      recents: [{ slug: "abc-1", name: "ABC 1" }],
      api: () => REFUSED,
    });
    await wait(60);
    assert.deepStrictEqual(app.calls.auth, [{ grant: "refresh_token" }]);
    assert.deepStrictEqual(app.calls.api.map((c) => c.path), ["/comments?slug=abc-1"]);
    assert.strictEqual(app.calls.api[0].authorization, "Bearer fresh-access", "the call used the refreshed token");
    assertRefused(app, SENTENCE);
    await wait(80);
    assert.strictEqual(app.calls.auth.length, 1, "no second refresh");
    assert.strictEqual(app.calls.api.length, 1, "no second call");
    app.close();
  });
  await check("sign-in with a correct password but an account not on the list: told at once, one sign-in only", async () => {
    const app = boot({ api: () => REFUSED });
    await wait(20);
    assert.strictEqual(app.view(), "login");
    app.el("email").value = "freelancer@example.com";
    app.el("password").value = "not-a-real-password";
    app.el("btn-signin").onclick();
    await wait(60);
    assert.deepStrictEqual(app.calls.auth, [{ grant: "password" }]);
    assert.deepStrictEqual(app.calls.api.map((c) => c.path), ["/episodes?q="]);
    assertRefused(app, SENTENCE);
    await wait(80);
    assert.strictEqual(app.calls.auth.length, 1, "does not sign in again by itself");
    assert.strictEqual(app.calls.api.length, 1);
    app.close();
  });
  await check("sign-in with an account that IS on the list: main view, session kept, no message", async () => {
    const app = boot({ api: (p) => (p === "/episodes?q=" ? { status: 200, body: "{\"episodes\":[]}" } : null) });
    await wait(20);
    app.el("email").value = "editor@example.com";
    app.el("password").value = "not-a-real-password";
    app.el("btn-signin").onclick();
    await wait(60);
    assert.strictEqual(app.view(), "main");
    assert.strictEqual(app.session().access_token, "fresh-access");
    assert.deepStrictEqual(app.status(), { text: "", kind: "" });
    // The check at sign-in is asked once, and an ordinary 401 on it changes nothing.
    assert.deepStrictEqual(app.calls.api.map((c) => c.path), ["/episodes?q="]);
    app.close();
    const b = boot({ api: () => EXPIRED });
    await wait(20);
    b.el("email").value = "editor@example.com";
    b.el("password").value = "not-a-real-password";
    b.el("btn-signin").onclick();
    await wait(60);
    assert.strictEqual(b.view(), "main");
    assert(b.session());
    b.close();
  });

  console.log("not on the Fame team list: every other call to the review tool");
  await check("refused on a call other than Load (episode search): the same sentence and sign-out", async () => {
    const app = boot({ session: true, api: () => REFUSED });
    await wait(20);
    assert.strictEqual(app.view(), "main");
    assert.strictEqual(app.calls.api.length, 0);
    app.el("ep-search").value = "acme";
    app.ctx.runEpisodeSearch();
    await wait(40);
    assert.deepStrictEqual(app.calls.api.map((c) => c.path), ["/episodes?q=acme"]);
    assertRefused(app, SENTENCE);
    app.close();
  });
  await check("an ordinary 401 on episode search behaves as before: still signed in, 'No episodes match'", async () => {
    const app = boot({ session: true, api: () => EXPIRED });
    await wait(20);
    app.el("ep-search").value = "acme";
    app.ctx.runEpisodeSearch();
    await wait(40);
    assert.strictEqual(app.view(), "main");
    assert(app.session());
    assert.deepStrictEqual(app.status(), { text: "", kind: "" });
    assert(/No episodes match/.test(app.el("ep-results").textContent), app.el("ep-results").textContent);
    app.close();
  });
  await check("an ordinary 401 on a call that reads the body still gets the body: cleanup shows 'unauthorized' as before", async () => {
    const app = boot({ session: true, api: () => EXPIRED });
    await wait(20);
    app.ctx.currentData = { slug: "abc-1" };
    let message = "";
    await app.ctx.cleanupRequest("GET").catch((e) => { message = e.message; });
    assert.strictEqual(message, "unauthorized");
    assert.strictEqual(app.view(), "main");
    assert(app.session());
    app.close();
  });
  await check("the sentence is not written over by answers that arrive late; pressing Sign in releases it", async () => {
    const app = boot({ session: true, recents: [{ slug: "abc-1", name: "ABC 1" }], api: () => REFUSED });
    await wait(40);
    assertRefused(app, SENTENCE);
    app.ctx.setStatus("Upload failed: something else", "error");
    app.ctx.setStatus("3 comments loaded.", "ok");
    assertRefused(app, SENTENCE);
    app.el("btn-signin").onclick(); // empty fields
    assert.deepStrictEqual(app.status(), { text: "Enter your email and password.", kind: "error" });
    app.close();
  });
  await check("Fame Enhance: a refused progress check stops the job instead of asking every few seconds", async () => {
    const app = boot({ session: true, api: () => REFUSED });
    await wait(20);
    app.ctx.ENH.pollMs = 1;
    const job = { id: "job-1", name: "host.wav", path: "/raw/host.wav", stage: "processing", noise: 100, voice: 100 };
    app.ctx.pollEnhanceJob(job);
    await wait(120);
    assert.deepStrictEqual(app.calls.api.map((c) => c.path), ["/enhance?id=job-1"], "asked once, not again");
    assert.strictEqual(job.stage, "error");
    assert.strictEqual(job.msg, "Stopped: " + SENTENCE);
    assertRefused(app, SENTENCE);
    app.close();
  });
  await check("Fame Enhance: an ordinary 401 on the progress check keeps trying, as before", async () => {
    const app = boot({ session: true, api: () => EXPIRED });
    await wait(20);
    app.ctx.ENH.pollMs = 1;
    const job = { id: "job-1", name: "host.wav", path: "/raw/host.wav", stage: "processing", noise: 100, voice: 100 };
    app.ctx.pollEnhanceJob(job);
    await wait(120);
    assert(app.calls.api.length >= 2, "polled " + app.calls.api.length + " time(s)");
    assert.strictEqual(job.stage, "processing");
    assert.strictEqual(app.view(), "main");
    assert(app.session());
    app.close();
  });
  await check("Fame Enhance: a refused download (made by the main process) gets the same sentence and sign-out", async () => {
    const app = boot({
      session: true,
      api: () => ({ status: 200, body: JSON.stringify({ job: { id: "job-1", status: "done" } }) }),
      download: () => ({ refused: "not_on_team_list", error: SENTENCE }),
    });
    await wait(20);
    app.ctx.ENH.pollMs = 1;
    const job = { id: "job-1", name: "host.wav", path: "/raw/host.wav", stage: "processing", noise: 100, voice: 100 };
    app.ctx.pollEnhanceJob(job);
    await wait(120);
    assert.strictEqual(app.calls.download.length, 1);
    assert.strictEqual(job.stage, "error");
    assert.strictEqual(job.msg, "Stopped: " + SENTENCE);
    assert.strictEqual(job.out, undefined, "nothing recorded as downloaded");
    assertRefused(app, SENTENCE);
    app.close();
  });

  console.log("not on the Fame team list: the download the main process makes");
  // A stand-in review tool on this machine; the real one is never called.
  const answers = {
    "/refused": { status: 401, body: REFUSED.body },
    "/expired": { status: 401, body: EXPIRED.body },
    "/html": { status: 401, body: "<html>Unauthorized</html>" },
    "/empty": { status: 401, body: "" },
    "/huge": { status: 401, body: "{\"code\":\"not_on_team_list\",\"error\":\"" + "x".repeat(200000) + "\"}" },
    "/gone": { status: 404, body: REFUSED.body },
    "/file": { status: 200, body: "RIFF-pretend-wav" },
  };
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    const a = answers[req.url] || { status: 500, body: "" };
    res.writeHead(a.status, { "content-type": "application/json" });
    res.end(a.body);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fame-download-"));
  const get = (name) => downloadFile({ url: base + name, token: "test-access", outPath: path.join(dir, "Fame Enhanced", name.slice(1) + ".wav") }, http.get);

  await check("download: a 401 with the code comes back with the sentence and the code", async () => {
    assert.deepStrictEqual(await get("/refused"), { ok: false, error: SENTENCE, code: "not_on_team_list" });
    assert.strictEqual(seen[seen.length - 1].authorization, "Bearer test-access");
    assert(!fs.existsSync(path.join(dir, "Fame Enhanced", "refused.wav")), "no file written for a refusal");
  });
  await check("download: any other 401 is 'Download failed (401)' with no code, as before", async () => {
    for (const name of ["/expired", "/html", "/empty", "/huge"]) {
      assert.deepStrictEqual(await get(name), { ok: false, error: "Download failed (401)" }, name);
    }
  });
  await check("download: other answers are untouched - 404 fails by number, 200 saves the file", async () => {
    assert.deepStrictEqual(await get("/gone"), { ok: false, error: "Download failed (404)" });
    const out = path.join(dir, "Fame Enhanced", "file.wav");
    assert.deepStrictEqual(await get("/file"), { ok: true, value: out });
    assert.strictEqual(fs.readFileSync(out, "utf8"), "RIFF-pretend-wav");
  });
  srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
};
