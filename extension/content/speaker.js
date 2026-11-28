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

  // Checks the element and its ::before / ::after layers (overlay frames are
  // often drawn there). cs(el, pseudo) -> computed style or null.
  function elHasFrame(el, cs) {
    for (const ps of [null, "::before", "::after"]) {
      const s = cs(el, ps);
      if (!s) continue;
      if (parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== "none" && isFrameColor(s.borderTopColor)) return true;
      if (parseFloat(s.outlineWidth) > 0 && s.outlineStyle !== "none" && isFrameColor(s.outlineColor)) return true;
      if (shadowHasFrame(s.boxShadow)) return true;
    }
    return false;
  }

  // Layout-independent (live 2026-11-28: the tile-grid route found nothing,
  // in the grid AND in the screen-share strip). Start at each person's name
  // label and climb. Each ancestor is checked, plus its direct children (a
  // frame is often an absolutely positioned sibling overlay). Climbing STOPS
  // before an ancestor that holds a second name label: past that point we
  // would be reading a neighbour's frame.
  // labels: [{ name, el }]. Returns { framed:[names], checked: n }.
  function framedNames(labels, cs, maxUp) {
    const out = [];
    const up = maxUp || 8;
    for (const { name, el } of labels) {
      let node = el;
      let hit = false;
      for (let i = 0; i < up && node && !hit; i++) {
        const others = labels.some((o) => o.el !== el && o.name !== name && node.contains(o.el));
        if (others) break;
        if (elHasFrame(node, cs)) hit = true;
        else {
          const kids = node.children || [];
          for (let k = 0; k < kids.length && k < MAX_DESC; k++) {
            if (kids[k].contains && kids[k].contains(el)) continue;
            if (elHasFrame(kids[k], cs)) { hit = true; break; }
          }
        }
        node = node.parentElement;
      }
      if (hit && out.indexOf(name) === -1) out.push(name);
    }
    return { framed: out, checked: labels.length };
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

  // Names to look for: Skool's call data (set by panel.js), else whatever the
  // tile labels give. Labels = leaf elements whose whole text is that name,
  // outside our own panel.
  let nameSource = null; // () => [names]
  let diag = "";

  function findLabels(names) {
    const want = new Set(names);
    const labels = [];
    const panelEl = document.getElementById("skool-dropzone-panel");
    for (const el of document.querySelectorAll("span,div,p")) {
      if (el.children.length) continue;
      const t = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!want.has(t)) continue;
      if (panelEl && panelEl.contains(el)) continue;
      labels.push({ name: t, el });
    }
    return labels;
  }

  function sampleOnce() {
    const cs = (el, ps) => {
      try {
        return window.getComputedStyle(el, ps || null);
      } catch {
        return null;
      }
    };
    let names = [];
    try {
      names = nameSource ? nameSource() : [];
    } catch {
      names = [];
    }
    const R = window.SDZRoster;
    if (!names.length && R && R.read) names = R.read(document).names;
    const labels = findLabels(names);
    const r = framedNames(labels, cs);
    diag = `${names.length} names known, ${labels.length} labels on screen, ${r.framed.length} with a yellow frame`;
    const t = Date.now();
    now = r.framed;
    samples.push({ t, names: r.framed });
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
    diagnose: () => diag,
    setNameSource: (fn) => {
      nameSource = typeof fn === "function" ? fn : null;
    },
    attribute: (t0, t1) => attributeSamples(samples, t0, t1),
    isFrameColor,
    shadowHasFrame,
    attributeSamples,
    framedNames,
  };
  if (typeof window !== "undefined") window.SDZSpeaker = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
