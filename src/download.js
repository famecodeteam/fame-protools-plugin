// Fame Enhance: stream a finished enhanced WAV from the review tool to disk
// (a long episode is hundreds of MB - never through the renderer).
//
// Its own file, apart from main.js, so `npm test` can run it against a
// local stand-in server: main.js needs Electron and cannot be loaded there.
// `get` is https.get in the app.
//
// This is the one call to the review tool that does not go through the
// renderer's apiFetch, so it has to read a 401 for itself. The review tool
// answers 401 both for a session that ran out and for a real login that is
// not on the Fame team list; only the body says which. The second kind
// comes back with code "not_on_team_list" and the server's sentence, so the
// panel can show that sentence instead of a bare "Download failed (401)".
const fs = require("fs");
const path = require("path");
const core = require("./core/mapping");

// Far more than the refusal body needs; stops a huge error page being held
// in memory just to decide it is not the refusal.
const MAX_REFUSAL_BODY = 64 * 1024;

function downloadFile({ url, token, outPath }, get) {
  return new Promise((resolve) => {
    try { fs.mkdirSync(path.dirname(outPath), { recursive: true }); } catch (e) { return resolve({ ok: false, error: "Could not make " + path.dirname(outPath) }); }
    get(url, { headers: { authorization: "Bearer " + token } }, (res) => {
      if (res.statusCode === 401) {
        const plain = { ok: false, error: "Download failed (401)" };
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => { if (body.length <= MAX_REFUSAL_BODY) body += d; });
        res.on("error", () => resolve(plain));
        res.on("end", () => {
          const sentence = body.length <= MAX_REFUSAL_BODY ? core.teamRefusal(401, body) : "";
          resolve(sentence ? { ok: false, error: sentence, code: core.NOT_ON_TEAM_CODE } : plain);
        });
        return;
      }
      if (res.statusCode !== 200) { res.resume(); return resolve({ ok: false, error: "Download failed (" + res.statusCode + ")" }); }
      const out = fs.createWriteStream(outPath);
      res.pipe(out);
      out.on("finish", () => resolve({ ok: true, value: outPath }));
      out.on("error", (e) => resolve({ ok: false, error: "Could not save: " + e.message }));
    }).on("error", (e) => resolve({ ok: false, error: "Download failed: " + e.message }));
  });
}

module.exports = { downloadFile };
