// Pure timeline mapping - shared by the renderer (as window.FameCore) and
// the Node test harness. Ported from the Premiere plugin's main.js and the
// Reaper plugin's Lua, rule for rule:
//
// - Candidates arrive in RAW-recording seconds and are mapped through the
//   clip that uses that recording (exact file name, Riverside speaker slug,
//   the speaker's name anywhere in the clip name, then a long clip whose
//   source range contains the moment).
// - A candidate wholly inside a clip maps even when shorter than 30 ms
//   (mouth clicks); only a sliver at a clip edge is refused.
// - Ranges are merged when within 120 ms and applied back-to-front.
// - A speaker owns EVERY track where most clips (or the track name) mention
//   them - an AE keeps a speaker on more than one track.

(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.FameCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function basename(p) { return String(p || "").split(/[\\/]/).pop(); }
  function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  function clipMentionsSpeaker(clipName, speaker) {
    if (!speaker) return false;
    var parts = String(speaker).split(/[\s_-]+/).filter(function (p) { return p.length > 2; });
    if (!parts.length) return false;
    var hay = String(clipName || "").toLowerCase();
    for (var i = 0; i < parts.length; i++) {
      if (hay.indexOf(parts[i].toLowerCase()) >= 0) return true;
    }
    return false;
  }

  function riversideMatch(name, speaker) {
    var re = new RegExp("^riverside[_-]" + escapeRe(speaker).replace(/[ _-]+/g, "[ _-]") + "[_-]", "i");
    return re.test(name || "");
  }

  // "Analyze what's on my timeline" uploads each speaker's own file as
  // "<speaker>__<filename>", so the analysis knows who is who whatever the
  // track was called. The file on the editor's disk still has its original
  // name, so the prefix has to come off before the two are compared - or
  // the very audio they just analysed reads as "not on timeline".
  function sameFile(candidateFile, clipFile) {
    if (!candidateFile || !clipFile) return false;
    if (candidateFile === clipFile) return true;
    var stripped = String(candidateFile).replace(/^[^\s]*?__/, "");
    return stripped !== candidateFile && stripped === clipFile;
  }

  function mapCandidate(c, clips) {
    var matches = clips.filter(function (cl) {
      var b = basename(cl.path) || cl.name;
      if (c.file && (sameFile(c.file, b) || sameFile(c.file, cl.name))) return true;
      if (c.speaker && (riversideMatch(b, c.speaker) || riversideMatch(cl.name, c.speaker))) return true;
      if (!c.file && !c.speaker) return /^riverside[_-]/i.test(b) || /^riverside[_-]/i.test(cl.name);
      return false;
    });
    // Fallback 1: the speaker's name on the clip, the file, or THE TRACK.
    // Pro Tools names a consolidated or recorded clip after the track or
    // "Audio 1_01"; the editor's own track name is the reliable handle, and
    // an AE always names the track after the person on it.
    if (!matches.length && c.speaker) {
      matches = clips.filter(function (cl) {
        return clipMentionsSpeaker(basename(cl.path) || cl.name, c.speaker) ||
          clipMentionsSpeaker(cl.name, c.speaker) ||
          clipMentionsSpeaker(cl.trackName, c.speaker);
      });
    }
    if (!matches.length) {
      matches = clips.filter(function (cl) {
        return (cl.outPoint - cl.inPoint) > 120 && c.startSec >= cl.inPoint - 0.5 && c.startSec <= cl.outPoint + 0.5;
      });
    }
    matches = matches.slice().sort(function (a, b) {
      var ka = a.type === "audio" ? 0 : 1, kb = b.type === "audio" ? 0 : 1;
      return ka - kb || a.start - b.start;
    });
    for (var i = 0; i < matches.length; i++) {
      var cl = matches[i];
      var s = Math.max(c.startSec, cl.inPoint);
      var e = Math.min(c.endSec, cl.outPoint);
      var whole = (e - s) >= (c.endSec - c.startSec) - 1e-6;
      if (e > s && (e - s > 0.03 || whole)) {
        var rate = cl.rate || 1;
        return { s: cl.start + (s - cl.inPoint) / rate, e: cl.start + (e - cl.inPoint) / rate, track: cl.track };
      }
    }
    return null;
  }

  // Ticked candidates -> merged ranges, back-to-front. `checks` is keyed by
  // candidate index; a candidate needs a mapped `_seq`.
  function selectedRanges(cands, checks) {
    var ranges = [];
    cands.forEach(function (c, i) {
      var idx = c._idx != null ? c._idx : i;
      if (checks[idx] && c._seq) ranges.push({ s: c._seq.s, e: c._seq.e });
    });
    ranges.sort(function (a, b) { return a.s - b.s; });
    var merged = [];
    ranges.forEach(function (r) {
      var last = merged[merged.length - 1];
      if (last && r.s - last.e <= 0.12) last.e = Math.max(last.e, r.e);
      else merged.push({ s: r.s, e: r.e });
    });
    merged.sort(function (a, b) { return b.s - a.s; });
    return merged;
  }

  // ALL tracks a speaker owns, by majority of clip names (or the track name).
  function tracksForSpeaker(clipsInfo, speaker) {
    var votes = {}, totals = {}, seen = {};
    (clipsInfo.clips || []).forEach(function (cl) {
      totals[cl.track] = (totals[cl.track] || 0) + 1;
      seen[cl.track] = cl.trackName;
      if (clipMentionsSpeaker(cl.name, speaker) || clipMentionsSpeaker(basename(cl.path), speaker) || clipMentionsSpeaker(cl.trackName, speaker)) {
        votes[cl.track] = (votes[cl.track] || 0) + 1;
      }
    });
    return Object.keys(totals).map(Number).filter(function (t) { return (votes[t] || 0) * 2 > totals[t]; }).sort(function (a, b) { return a - b; });
  }

  // Timeline seconds -> raw-source seconds through the clip under that moment.
  function sourceAnchor(t, clips) {
    for (var i = 0; i < clips.length; i++) {
      var cl = clips[i];
      if (t >= cl.start - 0.25 && t <= cl.end + 0.25) return cl.inPoint + (t - cl.start) * (cl.rate || 1);
    }
    return null;
  }

  function versionNewer(a, b) {
    var pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var x = pa[i] || 0, y = pb[i] || 0;
      if (x !== y) return x > y;
    }
    return false;
  }

  function median(list) {
    if (!list.length) return null;
    var c = list.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(c.length / 2);
    return c.length % 2 ? c[mid] : (c[mid - 1] + c[mid]) / 2;
  }

  // Why nothing landed - the sentence an editor and a maintainer can both
  // act on. Written from the first field report, where every row read
  // "not on timeline" and the panel said nothing about what it had seen.
  function unmappedReason(info, cands, daw) {
    if (!info) return "";
    var label = daw || "The DAW";
    var clips = info.clips || [];
    var errs = info.readErrors || [];
    if (!clips.length) {
      if (errs.length) return label + " would not report the clips on " + errs.length + " track(s): " + errs[0] + ".";
      return "This session has no audio clips on any track yet.";
    }
    var speakers = {};
    (cands || []).forEach(function (c) { if (c.speaker) speakers[c.speaker] = true; });
    var names = [];
    clips.forEach(function (cl) {
      var n = basename(cl.path) || cl.name || cl.trackName;
      if (n && names.indexOf(n) < 0 && names.length < 4) names.push(n);
    });
    var msg = "Read " + clips.length + " clip(s) across " + (info.trackNames || []).length + " track(s)" +
      ((info.trackNames || []).length ? " (" + info.trackNames.slice(0, 6).join(", ") + ")" : "") +
      ", but none of them line up with the recordings this analysis used" +
      (Object.keys(speakers).length ? " (" + Object.keys(speakers).join(", ") + ")" : "") +
      ". Clips seen: " + names.join(", ") + ".";
    if (info.noDefinition) msg += " " + info.noDefinition + " clip(s) came back without a source file, so only the track name could be matched.";
    if (errs.length) msg += " " + errs.length + " track(s) could not be read: " + errs[0] + ".";
    return msg + " Press Diagnostics, Copy for Tom, and send it over.";
  }

  // The client's edit rules from Team Portal (content to cut, audio/LFV lip
  // sync, shot rules), served on the brief as audioNotes. Only well-formed
  // rows survive, so an older server or junk data shows no box at all.
  function clientNotes(brief) {
    var list = (brief && Array.isArray(brief.audioNotes)) ? brief.audioNotes : [];
    var ok = list.filter(function (n) {
      return n && typeof n.label === "string" && typeof n.text === "string" && n.text !== "";
    });
    // Don'ts always first, whatever order they arrive in.
    return ok.filter(isDontNote).concat(ok.filter(function (n) { return !isDontNote(n); }));
  }

  // kind "dont", or the "Don't" label from a server that predates kind.
  function isDontNote(n) {
    return !!n && (n.kind === "dont" || n.label === "Don't" || n.label === "Don\u2019t");
  }

  // ---------- "not on the Fame team list" ----------
  //
  // The review tool answers 401 for two different reasons and only the body
  // says which. A session that ran out is cured by signing in again. An
  // account that is real but not on the Fame team list is NOT - signing in
  // again gets the same answer for ever - so the editor has to be told why,
  // in the server's own words: { error: "<sentence>", code: "not_on_team_list" }.
  var NOT_ON_TEAM_CODE = "not_on_team_list";
  // Only shown if the server sent the code without a sentence. Same words as
  // the review tool's own (lib/auth/team-member.ts there).
  var NOT_ON_TEAM_MESSAGE =
    "This account is not on the Fame team list. If you work with Fame, ask your manager to add you in the Team Portal.";

  // The sentence to show when this answer is the team-list refusal, or ""
  // for every other answer - so an ordinary 401 (expired session, empty
  // body, a proxy's HTML error page) is handled exactly as it always was.
  // Takes the body as raw text because it may be empty or not JSON at all.
  function teamRefusal(status, bodyText) {
    if (status !== 401) return "";
    var j;
    try { j = JSON.parse(String(bodyText == null ? "" : bodyText)); } catch (e) { return ""; }
    if (!j || typeof j !== "object" || j.code !== NOT_ON_TEAM_CODE) return "";
    var msg = typeof j.error === "string" ? j.error.trim() : "";
    return msg || NOT_ON_TEAM_MESSAGE;
  }

  return {
    teamRefusal: teamRefusal, NOT_ON_TEAM_CODE: NOT_ON_TEAM_CODE, NOT_ON_TEAM_MESSAGE: NOT_ON_TEAM_MESSAGE,
    clientNotes: clientNotes, isDontNote: isDontNote,
    basename: basename, clipMentionsSpeaker: clipMentionsSpeaker, mapCandidate: mapCandidate,
    unmappedReason: unmappedReason, sameFile: sameFile,
    selectedRanges: selectedRanges, tracksForSpeaker: tracksForSpeaker, sourceAnchor: sourceAnchor,
    versionNewer: versionNewer, median: median,
    MAX_LEVEL_FIX_DB: 30, FADE_SEC: 0.010,
  };
});
