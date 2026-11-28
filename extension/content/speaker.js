// skool-dropzone — who is speaking (ROADMAP U2, amended first slice, 2026-11-28)
//
// The operator's idea (live meeting 2026-07-22): keep the mic-based transcript
// exactly as it is, and stamp each line with the name on the tile that holds
// Skool's YELLOW active-speaker frame.
//
// How the frame is found: by its COLOUR, not by Skool's class names. The
// styled-components hashes rotate on every Skool rebuild; "a yellow border,
// outline or ring on a participant tile" survives a restyle as long as the frame
// stays yellow. Names come from roster.js (the one place that knows Skool's name
// labels).
//
// Honest bounds (also shown in the transcript, not hidden):
//   - The frame lags and flickers at speaker changes, so attribution there is
//     approximate. When it is not clear, the line says "(speaker unclear)" and
//     names the candidates. A confidently wrong name is worse than "unclear".
//   - Two people talking at once both get the frame -> "unclear: A / B".
//   - Tiles are paginated: a speaker whose tile is not on screen has no frame
//     to read -> "unclear".
//   - The mic still decides WHAT text there is (headphones = only you).
//
// Public API (window.SDZSpeaker):
//   start() / stop()          sample the page while transcription runs
//   current() -> [names]      who has the frame right now
//   attribute(t0, t1) -> { name|null, candidates:[...], label }
// Pure helpers (exported for the Node tests): isFrameColor, attributeSamples.

(function () {
  "use strict";

  const SAMPLE_MS = 300;
  const KEEP_MS = 120000; // sample history kept for attribution
  const LEAD_MS = 1500; // the frame and the recognizer both lag; look a bit earlier
  const MIN_SHARE = 0.6; // top name must hold the frame in >=60% of framed samples
  const MAX_DESC = 40; // elements per tile inspected for the frame

  // "rgb(250, 204, 21)" / "rgba(...)" -> true when it reads as Skool's yellow/amber.
  function isFrameColor(css) {
    if (typeof css !== "string") return false;
    const m = css.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+%?))?\s*\)/);
    if (!m) return false;
    const r = +m[1], g = +m[2], b = +m[3];
    let a = m[4] === undefined ? 1 : parseFloat(m[4]);
    if (m[4] && m[4].endsWith("%")) a = a / 100;
    if (!(a > 0.3)) return false;
    return r >= 200 && g >= 140 && b <= 150 && r - b >= 80 && g - b >= 40;
  }

  // box-shadow may hold several colours; any yellow one counts.
  function shadowHasFrame(shadow) {
    if (typeof shadow !== "string" || shadow === "none") return false;
    const colors = shadow.match(/rgba?\([^)]*\)/g) || [];
    return colors.some(isFrameColor);
  }

  function elHasFrame(el, cs) {
    const s = cs(el);
    if (!s) return false;
    if (parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== "none" && isFrameColor(s.borderTopColor)) return true;
    if (parseFloat(s.outlineWidth) > 0 && s.outlineStyle !== "none" && isFrameColor(s.outlineColor)) return true;
    return shadowHasFrame(s.boxShadow);
  }

  function tileHasFrame(tile, cs) {
    if (elHasFrame(tile, cs)) return true;
    const all = tile.querySelectorAll("*");
    const n = Math.min(all.length, MAX_DESC);
    for (let i = 0; i < n; i++) if (elHasFrame(all[i], cs)) return true;
    return false;
  }

  // samples: [{ t, names:[...] }]. Decide who spoke in [t0, t1].
  function attributeSamples(samples, t0, t1) {
    const from = t0 - LEAD_MS;
    const counts = new Map();
    let framed = 0;
    for (const s of samples) {
      if (s.t < from || s.t > t1 || !s.names.length) continue;
      framed++;
      for (const n of s.names) counts.set(n, (counts.get(n) || 0) + 1);
    }
    const ranked = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
    const candidates = ranked.slice(0, 3).map((e) => e[0]);
    if (!framed) return { name: null, candidates: [], label: "(speaker unclear)" };
    const [topName, topCount] = ranked[0];
    const second = ranked[1] ? ranked[1][1] : 0;
    if (topCount / framed >= MIN_SHARE && second / framed < MIN_SHARE) {
      return { name: topName, candidates, label: topName };
    }
    return { name: null, candidates, label: `(speaker unclear: ${candidates.join(" / ")})` };
  }

  // --- browser part ---
  let samples = [];
  let timer = null;
  let now = [];

  function sampleOnce() {
    const R = typeof window !== "undefined" && window.SDZRoster;
    if (!R || !R.findTiles || !R.nameOf) return;
    const cs = (el) => {
      try {
        return window.getComputedStyle(el);
      } catch {
        return null;
      }
    };
    const names = [];
    for (const tile of R.findTiles(document)) {
      if (!tileHasFrame(tile, cs)) continue;
      const n = R.nameOf(tile);
      if (n && names.indexOf(n) === -1) names.push(n);
    }
    const t = Date.now();
    now = names;
    samples.push({ t, names });
    while (samples.length && samples[0].t < t - KEEP_MS) samples.shift();
  }

  function start() {
    if (timer) return;
    sampleOnce();
    timer = setInterval(sampleOnce, SAMPLE_MS);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    now = [];
  }

  const api = {
    start,
    stop,
    current: () => now.slice(),
    attribute: (t0, t1) => attributeSamples(samples, t0, t1),
    isFrameColor,
    shadowHasFrame,
    attributeSamples,
  };
  if (typeof window !== "undefined") window.SDZSpeaker = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
