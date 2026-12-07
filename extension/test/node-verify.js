// skool-dropzone — headless verification harness (Node)
//
// Verifies the parts of the spine that DON'T need a browser:
//   1. crypto.js E2EE round-trip (real AES-GCM via Node's webcrypto)
//   2. full send -> wire -> receive path for a text message
//   3. file chunk -> base64 -> reassemble byte-exactness (edge cases)
//   4. the present-* wire-prefix contract (regression guard for the
//      Phase-5 viewer bug: presenter file must go out as present-start,
//      not file-start, or viewers never open the fullscreen overlay)
//
// What it CANNOT verify (needs a real/headless browser with WebRTC):
//   - RTCPeerConnection offer/answer/ICE handshake
//   - data-channel open + live mesh
//   - DOM overlay rendering
// Those are covered by extension/test/harness.html (two-tab manual test)
// and the signaling test (node-verify-signaling.js).
//
// Run:  node extension/test/node-verify.js

const fs = require("fs");
const path = require("path");
const vm = require("vm");

// --- tiny test rig ---
let pass = 0,
  fail = 0;
const fails = [];
function check(name, cond) {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    fails.push(name);
    console.log(`  FAIL ${name}`);
  }
}

// --- load crypto.js with a browser-ish global (window) shim ---
// Node 22 already provides crypto.subtle, btoa/atob, TextEncoder/Decoder as
// globals; crypto.js only additionally needs `window` to hang its export on.
globalThis.window = globalThis;
const cryptoSrc = fs.readFileSync(
  path.join(__dirname, "..", "content", "crypto.js"),
  "utf8"
);
vm.runInThisContext(cryptoSrc, { filename: "crypto.js" });
const SDZCrypto = globalThis.window.SDZCrypto;

// --- replicate transport.js chunking (kept in lockstep with the real file) ---
const CHUNK_BYTES = 16 * 1024;
function chunkToWire(bytes) {
  // mirrors transport.sendFile's chunk loop: subarray -> toB64 per chunk
  const total = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
  const out = [];
  for (let i = 0; i < total; i++) {
    const slice = bytes.subarray(
      i * CHUNK_BYTES,
      Math.min((i + 1) * CHUNK_BYTES, bytes.length)
    );
    out.push({ seq: i, data: SDZCrypto.toB64(slice) });
  }
  return { total, chunks: out };
}
function reassemble(total, chunks) {
  // mirrors panel.js endIncoming / present.js reassemble
  const parts = new Array(total);
  chunks.forEach((c) => {
    if (parts[c.seq] === undefined) parts[c.seq] = c.data;
  });
  const bufs = parts.map((b) => SDZCrypto.fromB64(b || ""));
  let len = 0;
  bufs.forEach((b) => (len += b.length));
  const all = new Uint8Array(len);
  let off = 0;
  bufs.forEach((b) => {
    all.set(b, off);
    off += b.length;
  });
  return all;
}
function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

(async () => {
  console.log("crypto round-trip:");
  const selfOk = await SDZCrypto.selfTest();
  check("SDZCrypto.selfTest() (AES-GCM round-trip + wrong-passphrase fails)", selfOk);

  // cross-passphrase isolation: same room id, different passphrase -> undecryptable
  {
    const room = "TgzjxszWRTp";
    const k1 = await SDZCrypto.deriveKey("alpha", room);
    const k2 = await SDZCrypto.deriveKey("beta", room);
    const sealed = await SDZCrypto.encrypt(k1, "secret");
    let isolated = false;
    try {
      await SDZCrypto.decryptText(k2, sealed);
    } catch {
      isolated = true;
    }
    check("different passphrase, same room id -> cannot decrypt", isolated);
  }

  // id-only convenience mode still round-trips (weaker, but functional)
  {
    const k = await SDZCrypto.deriveKey("", "room-xyz");
    const sealed = await SDZCrypto.encrypt(k, "conv");
    check("convenience mode (empty passphrase) round-trips", (await SDZCrypto.decryptText(k, sealed)) === "conv");
  }

  console.log("\nfull text send -> wire -> receive:");
  {
    const key = await SDZCrypto.deriveKey("pw", "room1");
    const obj = { kind: "text", body: "hello 🔒 dropzone" };
    // sender (transport.send): encrypt(JSON.stringify(obj)) -> JSON wire
    const wire = JSON.stringify(await SDZCrypto.encrypt(key, JSON.stringify(obj)));
    // receiver (transport.setupDataChannel.onmessage): parse -> decrypt -> parse
    const got = JSON.parse(await SDZCrypto.decryptText(key, JSON.parse(wire)));
    check("text obj survives encrypt->JSON->decrypt->parse", got.kind === "text" && got.body === obj.body);
  }

  console.log("\nfile chunk -> base64 -> reassemble byte-exactness:");
  const sizes = [
    ["empty (0 B)", 0],
    ["1 byte", 1],
    ["under one chunk (1000 B)", 1000],
    ["exactly one chunk (16384 B)", CHUNK_BYTES],
    ["one chunk + 1 (16385 B)", CHUNK_BYTES + 1],
    ["multi-chunk w/ partial tail (100003 B)", 100003],
    ["several whole chunks (49152 B)", CHUNK_BYTES * 3],
  ];
  for (const [label, n] of sizes) {
    const src = new Uint8Array(n);
    for (let i = 0; i < n; i++) src[i] = (i * 31 + 7) & 0xff; // deterministic pattern
    const { total, chunks } = chunkToWire(src);
    const back = reassemble(total, chunks);
    check(`reassemble ${label} [total=${total}]`, bytesEqual(src, back));
  }

  // out-of-order chunk delivery must still reassemble (parts[seq] is positional)
  {
    const src = new Uint8Array(100003);
    for (let i = 0; i < src.length; i++) src[i] = (i * 13 + 5) & 0xff;
    const { total, chunks } = chunkToWire(src);
    const shuffled = [...chunks].reverse();
    check("reassemble with out-of-order chunk delivery", bytesEqual(src, reassemble(total, shuffled)));
  }

  console.log("\nPhase-5 present-* wire-prefix contract (regression guard):");
  // This documents the REQUIRED behavior. Before the fix, transport.sendFile
  // ignored its prefix argument and always emitted file-start, so viewers
  // (which route on present-start) never opened the overlay. We load the real
  // transport.js source and assert it honors a prefix parameter.
  {
    const transportSrc = fs.readFileSync(
      path.join(__dirname, "..", "content", "transport.js"),
      "utf8"
    );
    // Static contract checks against the real source — no WebRTC needed.
    const sendFileSig = /async function sendFile\(([^)]*)\)/.exec(transportSrc);
    const params = sendFileSig ? sendFileSig[1].split(",").map((s) => s.trim()) : [];
    const hasPrefixParam = params.length >= 3;
    check("transport.sendFile accepts a 3rd (prefix/kind) parameter", hasPrefixParam);
    // It must be able to emit present-start (not only the hardcoded file-start).
    check("transport.sendFile can emit a present-start frame", /present-start|\$\{?\w*prefix|`\$\{prefix\}-start`|prefix \+ "-start"|prefix\s*\+\s*'-start'/.test(transportSrc) || /-start`/.test(transportSrc));
  }

  console.log("\nPhase-7 type-as-slides wiring (static contract — DOM paths need the two-tab test):");
  {
    const presentSrc = fs.readFileSync(path.join(__dirname, "..", "content", "present.js"), "utf8");
    check("present.js exports presentSlides", /presentSlides,/.test(presentSrc) && /function presentSlides\(/.test(presentSrc));
    check("present.js routes incoming slide-show", /case "slide-show":/.test(presentSrc));
    check("present.js routes incoming slide-page", /case "slide-page":/.test(presentSrc));
    check("presentSlides broadcasts a slide-show frame", /kind: "slide-show"/.test(presentSrc));
    check("presenter slot guard: busyAsPresenter swallows peer present/slide", /busyAsPresenter\(\)\) return true/.test(presentSrc));
    check("presenter slot guard: refuses to present over a presentation you're watching", /watchingSomeoneElse\(\)/.test(presentSrc));
  }

  console.log("\nSECURITY-AUDIT P1 — control-frame sender-binding (static contract):");
  {
    const presentSrc = fs.readFileSync(path.join(__dirname, "..", "content", "present.js"), "utf8");
    const panelSrc = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    const harnessSrc = fs.readFileSync(path.join(__dirname, "harness.js"), "utf8");
    const wbSrc = fs.readFileSync(path.join(__dirname, "..", "content", "whiteboard.js"), "utf8");
    check("present.handleMessage takes fromPeer", /function handleMessage\(obj,\s*fromPeer\)/.test(presentSrc));
    check("viewer overlay records its presenter peer", /presenter: t\.from/.test(presentSrc) && /presenter: fromPeer/.test(presentSrc));
    check("present-control honored only from the presenter", /case "present-control":[\s\S]{0,80}fromPresenter\(fromPeer\)/.test(presentSrc));
    check("present-close honored only from the presenter", /case "present-close":[\s\S]{0,80}fromPresenter\(fromPeer\)/.test(presentSrc));
    check("slide-page honored only from the presenter", /case "slide-page":[\s\S]{0,80}fromPresenter\(fromPeer\)/.test(presentSrc));
    check("panel dispatch passes fromPeer to handleMessage", /SDZPresent\.handleMessage\(obj,\s*fromPeer\)/.test(panelSrc) && /SDZWhiteboard\.handleMessage\(obj,\s*fromPeer\)/.test(panelSrc));
    check("harness dispatch passes fromPeer to handleMessage", /SDZPresent\.handleMessage\(obj,\s*fromPeer\)/.test(harnessSrc) && /SDZWhiteboard\.handleMessage\(obj,\s*fromPeer\)/.test(harnessSrc));
    check("whiteboard caps stroke buffer (flood guard)", /MAX_STROKES/.test(wbSrc) && /strokes\.splice\(0,/.test(wbSrc));
  }

  console.log("\nSECURITY-AUDIT P1 — control-frame sender-binding (behavioral, DOM-stubbed):");
  {
    // Minimal DOM/URL stub so present.js's open()/close() run headless. We only
    // observe the security-relevant state (SDZPresent.active), not rendering.
    const stubEl = () => ({
      className: "", textContent: "", src: "", alt: "", controls: false,
      dataset: {}, style: {},
      appendChild() {}, addEventListener() {}, removeEventListener() {}, remove() {},
      classList: { toggle() {}, add() {}, remove() {} },
    });
    const savedDoc = globalThis.document, savedURL = globalThis.URL;
    globalThis.document = {
      createElement: stubEl,
      documentElement: { appendChild() {} },
      addEventListener() {}, removeEventListener() {},
    };
    globalThis.URL = { createObjectURL: () => "blob:stub", revokeObjectURL() {} };

    const presentSrc2 = fs.readFileSync(path.join(__dirname, "..", "content", "present.js"), "utf8");
    vm.runInThisContext(presentSrc2, { filename: "present.js" });
    const P = globalThis.window.SDZPresent;

    // Peer "A" presents a 1-byte image; viewer overlay opens bound to A.
    P.handleMessage({ kind: "present-start", id: "f1", name: "x.png", type: "image/png", total: 1 }, "A");
    P.handleMessage({ kind: "present-chunk", id: "f1", seq: 0, data: SDZCrypto.toB64(new Uint8Array([65])) }, "A");
    P.handleMessage({ kind: "present-end", id: "f1" }, "A");
    check("viewer overlay opens from presenter A", P.active === true);

    // Foreign peer "B" tries to close A's presentation -> must be IGNORED.
    P.handleMessage({ kind: "present-close" }, "B");
    check("present-close from a NON-presenter peer is rejected", P.active === true);

    // The real presenter "A" closes -> must work.
    P.handleMessage({ kind: "present-close" }, "A");
    check("present-close from the presenter closes the overlay", P.active === false);

    // A peer "B" cannot hijack a presentation you are watching from "A".
    P.handleMessage({ kind: "present-start", id: "f2", name: "y.png", type: "image/png", total: 1 }, "A");
    P.handleMessage({ kind: "present-chunk", id: "f2", seq: 0, data: SDZCrypto.toB64(new Uint8Array([66])) }, "A");
    P.handleMessage({ kind: "present-end", id: "f2" }, "A");
    P.handleMessage({ kind: "present-start", id: "f3", name: "evil.png", type: "image/png", total: 1 }, "B");
    P.handleMessage({ kind: "present-chunk", id: "f3", seq: 0, data: SDZCrypto.toB64(new Uint8Array([67])) }, "B");
    P.handleMessage({ kind: "present-end", id: "f3" }, "B"); // hijack attempt
    check("a different peer cannot hijack the overlay you're watching", P.active === true);
    P.handleMessage({ kind: "present-close" }, "A"); // cleanup

    globalThis.document = savedDoc;
    globalThis.URL = savedURL;
  }

  console.log("\nSECURITY-AUDIT P2 — receiver clamps on attacker-controlled total/seq:");
  {
    const presentSrc3 = fs.readFileSync(path.join(__dirname, "..", "content", "present.js"), "utf8");
    const panelSrc2 = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    check("present.js clamps present-start total", /obj\.total > MAX_CHUNKS/.test(presentSrc3));
    check("present.js bounds present-chunk seq", /obj\.seq < t\.total/.test(presentSrc3));
    check("panel.js clamps file-start total", /obj\.total > MAX_CHUNKS/.test(panelSrc2));
    check("panel.js bounds file-chunk seq", /obj\.seq >= t\.total/.test(panelSrc2));

    // behavioral: an out-of-range total must be rejected (no overlay opens, no alloc).
    const stubEl = () => ({ className: "", textContent: "", src: "", alt: "", controls: false, dataset: {}, style: {}, appendChild() {}, addEventListener() {}, removeEventListener() {}, remove() {}, classList: { toggle() {}, add() {}, remove() {} } });
    const sDoc = globalThis.document, sURL = globalThis.URL;
    globalThis.document = { createElement: stubEl, documentElement: { appendChild() {} }, addEventListener() {}, removeEventListener() {} };
    globalThis.URL = { createObjectURL: () => "blob:stub", revokeObjectURL() {} };
    const P = globalThis.window.SDZPresent;
    P.handleMessage({ kind: "present-start", id: "big", name: "x.png", type: "image/png", total: 1e6 }, "A"); // > MAX_CHUNKS
    P.handleMessage({ kind: "present-chunk", id: "big", seq: 0, data: SDZCrypto.toB64(new Uint8Array([65])) }, "A");
    P.handleMessage({ kind: "present-end", id: "big" }, "A");
    check("present-start with out-of-range total is rejected (no overlay)", P.active === false);
    globalThis.document = sDoc;
    globalThis.URL = sURL;
  }

  console.log("\nSECURITY-AUDIT P4/P5/P6 — service worker, manifest CSP, blob-MIME:");
  {
    const swSrc = fs.readFileSync(path.join(__dirname, "..", "background", "service-worker.js"), "utf8");
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
    const panelSrc = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    const presentSrc = fs.readFileSync(path.join(__dirname, "..", "content", "present.js"), "utf8");
    // P4
    check("SW rejects ports from a foreign extension id", /port\.sender\.id !== chrome\.runtime\.id/.test(swSrc));
    check("SW caps concurrent signaling sockets", /openSockets >= MAX_SOCKETS/.test(swSrc));
    // P5
    check("manifest declares a content_security_policy", !!(manifest.content_security_policy && manifest.content_security_policy.extension_pages));
    check("manifest CSP restricts script-src to self", /script-src 'self'/.test((manifest.content_security_policy || {}).extension_pages || ""));
    // P6 wiring
    check("panel.js sanitizes blob MIME (safeMime)", /new Blob\(\[all\], \{ type: safeMime/.test(panelSrc));
    check("present.js sanitizes blob MIME (safeMime)", /type: safeMime\(type\)/.test(presentSrc));
    // P6 logic — replicate the shared allowlist (kept in lockstep with the source)
    const SAFE_MIME = /^(image\/(png|jpe?g|gif|webp|bmp)|video\/(mp4|webm|ogg)|audio\/(mpeg|mp4|ogg|wav|webm)|application\/pdf)$/;
    const safeMime = (t) => { t = String(t || "").toLowerCase().split(";")[0].trim(); return SAFE_MIME.test(t) ? t : "application/octet-stream"; };
    check("safeMime: text/html -> octet-stream", safeMime("text/html") === "application/octet-stream");
    check("safeMime: image/svg+xml -> octet-stream (svg can script)", safeMime("image/svg+xml") === "application/octet-stream");
    check("safeMime: image/png preserved", safeMime("image/png") === "image/png");
    check("safeMime: application/pdf preserved", safeMime("application/pdf") === "application/pdf");
    check("safeMime: video/mp4 preserved", safeMime("video/mp4") === "video/mp4");
  }

  console.log("\nSECURITY-AUDIT H2 — convenience-mode confirm (UX; browser-retest owed):");
  {
    const panelSrc = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    check("blank Join requires an explicit convenience confirm", /!passphrase && !convenienceConfirmed/.test(panelSrc));
    check("passphrase placeholder no longer silently invites blank", !/leave blank = convenience mode/.test(panelSrc));
  }

  console.log("\nRoom safe-word (light key-confirmation fingerprint):");
  {
    const fp1 = await SDZCrypto.roomFingerprint("otter", "room-A");
    const fp1b = await SDZCrypto.roomFingerprint("otter", "room-A");
    check("safe-word is deterministic (same passphrase+room)", fp1 === fp1b);
    check("safe-word renders 5 emoji", fp1.split(" ").filter(Boolean).length === 5);
    check("different passphrase -> different safe-word", fp1 !== (await SDZCrypto.roomFingerprint("otterX", "room-A")));
    check("different room -> different safe-word", fp1 !== (await SDZCrypto.roomFingerprint("otter", "room-B")));
    const conv = await SDZCrypto.roomFingerprint("", "room-A");
    check("convenience-mode safe-word deterministic + != passphrase one", conv === (await SDZCrypto.roomFingerprint("", "room-A")) && conv !== fp1);
  }

  console.log("\nManual connect-code signaling (codec — orchestration is browser-test-owed):");
  {
    // manual-signal.js only touches RTCPeerConnection / SDZTransport INSIDE the
    // handshake functions (not called here), so loading + the codec are pure.
    // window shim already set above; btoa/atob are Node 22 globals.
    const manualSrc = fs.readFileSync(path.join(__dirname, "..", "content", "manual-signal.js"), "utf8");
    vm.runInThisContext(manualSrc, { filename: "manual-signal.js" });
    const M = globalThis.window.SDZManual;
    check("SDZManual exposed with codec", !!M && typeof M.encodeConnectCode === "function");

    const offer = { type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\na=ice-ufrag:abcd\r\n" };
    const code = M.encodeConnectCode(offer);
    check("offer code carries the SDZ1. marker", /^SDZ1\./.test(code));
    const round = M.decodeConnectCode(code);
    check("encode->decode round-trips type", round.type === "offer");
    check("encode->decode round-trips sdp byte-exactly", round.sdp === offer.sdp);
    check("answer code decodes as answer", M.decodeConnectCode(M.encodeConnectCode({ type: "answer", sdp: "v=0\r\n" })).type === "answer");

    // Tolerates whitespace/line-wraps a chat client may insert mid-paste.
    const wrapped = code.slice(0, 20) + "\n   " + code.slice(20);
    check("decode tolerates injected whitespace/newlines", M.decodeConnectCode(wrapped).sdp === offer.sdp);

    // Rejects malformed input with a clear throw (not a silent bad connection).
    const throws = (fn) => { try { fn(); return false; } catch { return true; } };
    check("decode rejects a non-connect-code", throws(() => M.decodeConnectCode("hello, paste me")));
    check("decode rejects a corrupted code", throws(() => M.decodeConnectCode("SDZ1.!!!notbase64!!!")));
    check("decode rejects a wrong-type payload", throws(() => M.decodeConnectCode("SDZ1." + Buffer.from('{"v":1,"t":"nope","s":"x"}').toString("base64"))));
  }

  console.log("\nF2/F3 room-honesty contracts (verification 2026-07-19):");
  {
    const txSrc = fs.readFileSync(path.join(__dirname, "..", "content", "transcribe.js"), "utf8");
    const panelSrc = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    // F2: transcription must broadcast its on/off status — and ONLY status
    // (no transcript content path may reach the transport).
    check("transcribe.js broadcasts tx-status on/off (F2)", /kind:\s*"tx-status"/.test(txSrc) && /broadcastStatus\(true\)/.test(txSrc) && /broadcastStatus\(false\)/.test(txSrc));
    check("transcribe.js sends NO transcript content over transport (F2)", !/send\(\{[^}]*(body|text|transcript|line)/.test(txSrc));
    check("panel.js renders incoming tx-status (F2)", /case "tx-status":/.test(panelSrc) && /transcription ON/.test(panelSrc));
    // F3: convenience mode must not present the safe-word as a privacy signal.
    check("safe-word relabeled in convenience mode (F3)", /Room check \(no passphrase\)/.test(panelSrc) && /NOTHING about privacy/.test(panelSrc));
  }

  console.log("\nWhiteboard wire protocol (stroke/undo/clear state machine — DOM rendering is browser-test-owed):");
  {
    // whiteboard.js touches the DOM only inside open()/toolbar code paths; the
    // handleMessage state machine is guarded so state accumulates headlessly.
    const wbSrc = fs.readFileSync(path.join(__dirname, "..", "content", "whiteboard.js"), "utf8");
    vm.runInThisContext(wbSrc, { filename: "whiteboard.js" });
    const WB = globalThis.window.SDZWhiteboard;
    check("SDZWhiteboard exposed with handleMessage + undo", !!WB && typeof WB.handleMessage === "function" && typeof WB.undo === "function");

    const seg = (path, n) => ({ x0: 0.1, y0: 0.1, x1: 0.2, y1: 0.2 + n / 100, color: "#ef4444", width: 4, eraser: false, path });
    check("wb-stroke frames accumulate", WB.handleMessage({ kind: "wb-stroke", stroke: seg("p-aaa", 1) }) && WB.handleMessage({ kind: "wb-stroke", stroke: seg("p-aaa", 2) }) && WB.strokeCount === 2);
    WB.handleMessage({ kind: "wb-stroke", stroke: seg("p-bbb", 3) });
    check("malformed wb-stroke consumed but ignored", WB.handleMessage({ kind: "wb-stroke", stroke: "nope" }) && WB.strokeCount === 3);
    check("wb-undo removes exactly that gesture's segments", WB.handleMessage({ kind: "wb-undo", path: "p-aaa" }) && WB.strokeCount === 1);
    check("wb-undo for unknown path is a no-op", WB.handleMessage({ kind: "wb-undo", path: "p-zzz" }) && WB.strokeCount === 1);
    check("malformed wb-undo consumed but ignored", WB.handleMessage({ kind: "wb-undo", path: 42 }) && WB.handleMessage({ kind: "wb-undo" }) && WB.strokeCount === 1);
    check("undo() with no own gestures is a no-op", (WB.undo(), WB.strokeCount === 1));
    check("wb-clear zeroes the board", WB.handleMessage({ kind: "wb-clear" }) && WB.strokeCount === 0);
    check("non-wb kinds are not consumed", WB.handleMessage({ kind: "text", body: "hi" }) === false);

    // Flood guard (SECURITY-AUDIT P1/P2): cap holds under a stroke flood.
    for (let i = 0; i < 5100; i++) WB.handleMessage({ kind: "wb-stroke", stroke: seg("p-flood", i) });
    check("stroke flood rolls off at the 5000 cap", WB.strokeCount === 5000);
    WB.handleMessage({ kind: "wb-clear" });
  }

  console.log("\nWhiteboard late-joiner sync (wb-sync request/response):");
  {
    const WB = globalThis.window.SDZWhiteboard;
    const seg = (path, n) => ({ x0: 0.1, y0: 0.1, x1: 0.3, y1: 0.1 + n / 200, color: "#2563eb", width: 4, eraser: false, path });

    // board is empty after the flood-cap test's wb-clear
    check("empty board can request sync", WB.strokeCount === 0 && WB.requestSync() === true);
    check("second request while outstanding is refused", WB.requestSync() === false);

    // first replier wins; batches append
    WB.handleMessage({ kind: "wb-sync", seq: 0, total: 2, strokes: [seg("p-s1", 1), seg("p-s1", 2)] }, "pA");
    check("first sync batch accepted (2 segs)", WB.strokeCount === 2);
    WB.handleMessage({ kind: "wb-sync", seq: 0, total: 1, strokes: [seg("p-x", 9)] }, "pB");
    check("competing replier ignored (first wins)", WB.strokeCount === 2);
    WB.handleMessage({ kind: "wb-sync", seq: 1, total: 2, strokes: [seg("p-s2", 3)] }, "pA");
    check("final batch completes sync (3 segs)", WB.strokeCount === 3);
    WB.handleMessage({ kind: "wb-sync", seq: 0, total: 1, strokes: [seg("p-evil", 6)] }, "pC");
    check("unsolicited wb-sync after completion ignored", WB.strokeCount === 3);
    check("request after successful sync refused (syncDone)", WB.requestSync() === false);

    // reply side: batches chunk correctly
    const frames = WB.syncBatches();
    check("syncBatches chunks the board (1 frame, 3 segs)", frames.length === 1 && frames[0].kind === "wb-sync" && frames[0].total === 1 && frames[0].strokes.length === 3);
    check("wb-sync-req with strokes present is consumed", WB.handleMessage({ kind: "wb-sync-req" }, "pD") === true);
    WB.handleMessage({ kind: "wb-clear" });
  }

  console.log("\nReactions + polls state machine (engage.js — DOM rendering is browser-test-owed):");
  {
    const engageSrc = fs.readFileSync(path.join(__dirname, "..", "content", "engage.js"), "utf8");
    vm.runInThisContext(engageSrc, { filename: "engage.js" });
    const E = globalThis.window.SDZEngage;
    const events = [];
    E.onEvent = (ev) => events.push(ev);

    check("SDZEngage exposed", !!E && typeof E.handleMessage === "function");

    // reactions: allowlist in, junk out
    check("allowlisted reaction emits event", E.handleMessage({ kind: "react", emoji: "🎉" }, "pA") && events.some((e) => e.type === "react" && e.emoji === "🎉"));
    events.length = 0;
    check("non-allowlisted reaction consumed but silent", E.handleMessage({ kind: "react", emoji: "<script>" }, "pA") && events.length === 0);

    // own poll lifecycle
    check("createPoll rejects 1 option", E.createPoll("Q?", ["only"]) === null);
    check("createPoll rejects empty question", E.createPoll("  ", ["a", "b"]) === null);
    const frame = E.createPoll("Lunch?", ["Pizza", "Sushi"]);
    check("createPoll returns poll-start frame", !!frame && frame.kind === "poll-start" && frame.opts.length === 2);
    const myId = frame.id;
    check("own vote records + re-vote replaces (last wins)", (E.vote(myId, 0), E.vote(myId, 1), E.getPoll(myId).myVote === 1 && E.getPoll(myId).total === 1));

    // remote poll + vote dedup
    E.handleMessage({ kind: "poll-start", id: "poll-remote", q: "Color?", opts: ["Red", "Blue"] }, "pA");
    check("remote poll-start registers (not mine)", E.getPoll("poll-remote") && E.getPoll("poll-remote").mine === false);
    E.handleMessage({ kind: "poll-vote", id: "poll-remote", opt: 0 }, "pB");
    E.handleMessage({ kind: "poll-vote", id: "poll-remote", opt: 1 }, "pB");
    E.handleMessage({ kind: "poll-vote", id: "poll-remote", opt: 0 }, "pC");
    const rp = E.getPoll("poll-remote");
    check("per-peer vote dedup: 2 voters, pB re-vote replaced", rp.total === 2 && rp.counts[0] === 1 && rp.counts[1] === 1);
    check("out-of-range vote ignored", E.handleMessage({ kind: "poll-vote", id: "poll-remote", opt: 9 }, "pD") && E.getPoll("poll-remote").total === 2);

    // sender-bound close (the P1 present-close rule)
    E.handleMessage({ kind: "poll-close", id: "poll-remote" }, "pB");
    check("poll-close from NON-creator ignored", E.getPoll("poll-remote").open === true);
    E.handleMessage({ kind: "poll-close", id: "poll-remote" }, "pA");
    check("poll-close from creator closes", E.getPoll("poll-remote").open === false);
    check("closePoll() on a foreign poll returns null", E.closePoll("poll-remote") === null);
    check("closePoll() on own poll returns frame", (() => { const f = E.closePoll(myId); return !!f && f.kind === "poll-close" && f.id === myId; })());

    // malformed / flood shapes
    check("poll-start with 7 options ignored", E.handleMessage({ kind: "poll-start", id: "poll-x7", q: "Q", opts: ["1", "2", "3", "4", "5", "6", "7"] }, "pA") && !E.getPoll("poll-x7"));
    check("duplicate poll id ignored", E.handleMessage({ kind: "poll-start", id: "poll-remote", q: "again?", opts: ["a", "b"] }, "pZ") && E.getPoll("poll-remote").q === "Color?");
    check("non-engage kinds not consumed", E.handleMessage({ kind: "text", body: "hi" }, "pA") === false);
  }

  console.log("\nBreakout rooms (switchRoom derivation/teardown — live mesh re-join is browser-test-owed):");
  {
    // transport.js only touches chrome.runtime inside connectSignaling — a
    // 4-method port stub makes init/switchRoom drivable headlessly.
    globalThis.chrome = {
      runtime: {
        connect: () => ({
          onMessage: { addListener() {} },
          onDisconnect: { addListener() {} },
          postMessage() {},
          disconnect() {},
        }),
      },
    };
    const tSrc = fs.readFileSync(path.join(__dirname, "..", "content", "transport.js"), "utf8");
    vm.runInThisContext(tSrc, { filename: "transport.js" });
    const T = globalThis.window.SDZTransport;
    await T.init({ passphrase: "pw", room: "meet-1", onMessage() {}, onStatus() {} });
    check("init joins base room", T.joined === true && T.room === "meet-1");
    check("switchRoom derives salted breakout room", (await T.switchRoom({ suffix: "design" })) === true && T.room === "meet-1#b:design");
    check("switch to the room you're in is a no-op", (await T.switchRoom({ suffix: "design" })) === false);
    check("peers cleared on switch", T.count === 0);
    check("suffix null returns to the main room", (await T.switchRoom({ suffix: null })) === true && T.room === "meet-1");

    const panelSrc = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    check("panel routes breakout-open with name validation", /case "breakout-open":/.test(panelSrc) && /BREAKOUT_NAME_RE/.test(panelSrc));
    check("panel announces the door before leaving (breakout-open before switch)", /breakout-open", name \}\);\s*\n\s*switchToRoom\(name\)/.test(panelSrc));
  }

  console.log("\nRe-mount seam (v0.8.1 — DOM wipe must not show a dead join screen over a live mesh):");
  {
    const panelSrc = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    const txSrc = fs.readFileSync(path.join(__dirname, "..", "content", "transcribe.js"), "utf8");
    // The observer/popstate paths must go through the named seam, not inline ensureHost.
    check("MutationObserver path uses remountHost seam", /new MutationObserver\(\(\) => \{\s*\n\s*remountHost\(\);/.test(panelSrc));
    check("popstate path uses remountHost seam", /addEventListener\("popstate", \(\) => \{\s*\n\s*remountHost\(\);/.test(panelSrc));
    // The seam must restore connection UI + transcript, not just re-render messages.
    check("remountHost restores connection UI", /function remountHost\(\)[\s\S]{0,400}restoreConnectionUi\(\)/.test(panelSrc));
    check("remountHost restores transcript box", /function remountHost\(\)[\s\S]{0,500}SDZTranscribe\.remount/.test(panelSrc));
    // Restored UI must show the joined state (locked passphrase, "Joined" button).
    check("restoreConnectionUi locks passphrase + shows Joined", /function restoreConnectionUi\(\)[\s\S]{0,600}join\.textContent = "Joined"/.test(panelSrc) && /function restoreConnectionUi\(\)[\s\S]{0,600}pass\.disabled = true/.test(panelSrc));
    check("restoreConnectionUi no-ops when not connected", /function restoreConnectionUi\(\) \{\s*\n\s*if \(!connected\) return;/.test(panelSrc));
    // Transcript side: remount exported, visibility survives, lines-only state still restores.
    check("transcribe exports remount", /window\.SDZTranscribe = \{\s*\n\s*toggle,\s*\n\s*remount,/.test(txSrc));
    check("transcribe remount preserves visibility", /function remount\(\)[\s\S]{0,300}box\.hidden = !visible/.test(txSrc));
    check("transcribe toggle tracks visibility", /visible = !box\.hidden/.test(txSrc));
  }

  console.log("\nRecognizer liveness (live-test 2026-07-29 — recognizer died silently mid-meeting, UI said recording):");
  {
    const txSrc = fs.readFileSync(path.join(__dirname, "..", "content", "transcribe.js"), "utf8");
    // A failed start() must schedule its own retry — a never-started recognizer fires no onend.
    check("failed start() schedules a retry (not onend-reliant)", /rec\.start\(\);\s*\n\s*\} catch \(err\) \{[\s\S]{0,500}scheduleRestart\("start failed: "/.test(txSrc) && /function scheduleRestart\([\s\S]{0,1200}setTimeout\(\(\) => \{\s*\n\s*if \(running\) startRec\(\);/.test(txSrc));
    // The watchdog is the backstop for every silent-death mode we can't enumerate.
    check("watchdog restarts a quiet recognizer", /function armWatchdog\(\)[\s\S]{0,600}Date\.now\(\) - lastEventAt > WATCHDOG_MS[\s\S]{0,200}startRec\(\)/.test(txSrc));
    check("watchdog disarmed on deliberate stop", /if \(!running\) \{\s*\n\s*disarmWatchdog\(\);/.test(txSrc));
    // Liveness must be shown from recognizer events, not user intent.
    check("liveness badge driven by onstart", /rec\.onstart = \(\) => \{[\s\S]{0,200}setState\("live"\)/.test(txSrc));
    check("recognizer events feed lastEventAt", /rec\.onresult = \(ev\) => \{\s*\n\s*lastEventAt = Date\.now\(\)/.test(txSrc));
  }

  console.log("\nUnreachable speech service (live-test 2026-11-30 — Brave answered every start with 'network', panel retried all meeting):");
  {
    const txSrc = fs.readFileSync(path.join(__dirname, "..", "content", "transcribe.js"), "utf8");
    // Run the real onerror handler against a fake recognizer, not just regex the source.
    const made = [];
    const shown = { interim: "", sent: [] };
    function FakeRecognizer() {
      made.push(this);
      this.start = () => {
        if (FakeRecognizer.failStart) {
          const err = new Error("already started");
          err.name = "InvalidStateError";
          throw err;
        }
      };
      this.stop = () => {};
    }
    const fakeElement = () => ({
      hidden: false, dataset: {}, classList: { toggle() {}, add() {} }, style: {},
      addEventListener(type, fn) { this["on_" + type] = fn; },
      appendChild() {}, querySelector() { return null; },
      set textContent(v) { this._text = v; }, get textContent() { return this._text || ""; },
    });
    const parts = {};
    const box = fakeElement();
    box.querySelector = (sel) => {
      if (!parts[sel]) parts[sel] = fakeElement();
      if (sel === ".sdz-tx-interim") {
        Object.defineProperty(parts[sel], "textContent", { set(v) { shown.interim = v; }, get() { return shown.interim; }, configurable: true });
      }
      return parts[sel];
    };
    const panelEl = fakeElement();
    // The script builds its own box on first use (that is where it wires the
    // Start button), so the panel only "contains" the box once it was created.
    let boxCreated = false;
    panelEl.querySelector = (sel) => (sel === ".sdz-transcript" && boxCreated ? box : null);
    // Captured timers and a clock the test moves by hand, so "how long did the
    // session live" and "how long until the next try" can be checked exactly.
    const timeouts = [];
    const clock = { now: 1000000 };
    class FakeDate extends Date {
      static now() { return clock.now; }
    }
    const badge = () => (parts[".sdz-tx-state"] ? parts[".sdz-tx-state"].textContent : "");
    function runTranscribe(navigatorObj) {
      boxCreated = false;
      Object.keys(parts).forEach((sel) => delete parts[sel]);
      made.length = 0;
      shown.interim = "";
      shown.sent = [];
      const win = {
        SpeechRecognition: FakeRecognizer,
        SDZTransport: { joined: true, send: (m) => shown.sent.push(m) },
      };
      const doc = { getElementById: () => panelEl, createElement: () => { boxCreated = true; return box; } };
      timeouts.length = 0;
      clock.now = 1000000;
      new Function("window", "document", "navigator", "setInterval", "clearInterval", "setTimeout", "Date", txSrc)(
        win, doc, navigatorObj, () => 1, () => {}, (fn, ms) => { timeouts.push({ fn, ms }); return 1; }, FakeDate
      );
      win.SDZTranscribe.toggle();
      return { start: () => box.querySelector(".sdz-tx-start").on_click(), win };
    }

    const brave = runTranscribe({ brave: {} });
    brave.start();
    made[made.length - 1].onerror({ error: "network" });
    made[made.length - 1].onerror({ error: "network" });
    check("two network errors still say retrying (no early give-up)", /retrying/.test(shown.interim));
    made[made.length - 1].onerror({ error: "network" });
    check("third network error in a row stops and names Brave", /Transcript stopped/.test(shown.interim) && /Brave/.test(shown.interim) && /Chrome or Edge/.test(shown.interim));
    check("giving up tells the room transcription is off", shown.sent.length > 0 && shown.sent[shown.sent.length - 1].on === false);

    const other = runTranscribe({});
    other.start();
    for (let i = 0; i < 3; i++) made[made.length - 1].onerror({ error: "network" });
    check("outside Brave the stop message does not blame Brave", /Transcript stopped/.test(shown.interim) && !/Brave does not/.test(shown.interim));

    const recovering = runTranscribe({ brave: {} });
    recovering.start();
    made[made.length - 1].onerror({ error: "network" });
    made[made.length - 1].onerror({ error: "network" });
    made[made.length - 1].onresult({ resultIndex: 0, results: [] });
    made[made.length - 1].onerror({ error: "network" });
    check("a recognized result resets the count (no give-up on scattered errors)", !/Transcript stopped/.test(shown.interim));

    console.log("\nRestart loop shows its reason (live-test 2026-12-02 — badge flipped once a second all call, reason thrown away):");
    const looping = runTranscribe({});
    looping.start();
    let session = made[made.length - 1];
    session.onstart();
    check("a fresh start shows plain listening, no count", badge() === "● listening");
    clock.now += 700;
    session.onerror({ error: "audio-capture" });
    session.onend();
    check("the badge names Chrome's reason for the end", /audio-capture/.test(badge()) && /microphone unavailable/.test(badge()));
    check("the badge counts the restart", /1 restart(?!s)/.test(badge()));
    check("a session that died young waits longer than 250 ms", timeouts[timeouts.length - 1].ms === 500);
    timeouts[timeouts.length - 1].fn();
    check("the retry starts a NEW recognizer", made[made.length - 1] !== session);
    session = made[made.length - 1];
    session.onstart();
    check("listening keeps showing the count", /listening/.test(badge()) && /1 restart/.test(badge()));
    clock.now += 700;
    session.onend();
    check("an end with no error code says so instead of inventing one", /no reason given/.test(badge()) && !/audio-capture/.test(badge()));
    check("the wait keeps doubling while sessions die young", timeouts[timeouts.length - 1].ms === 1000);
    for (let i = 0; i < 6; i++) {
      timeouts[timeouts.length - 1].fn();
      made[made.length - 1].onstart();
      clock.now += 300;
      made[made.length - 1].onend();
    }
    check("the wait is capped at 8 s", timeouts[timeouts.length - 1].ms === 8000);
    timeouts[timeouts.length - 1].fn();
    session = made[made.length - 1];
    session.onstart();
    clock.now += 30000;
    session.onend();
    check("a session that lived normally goes back to the quick 250 ms restart", timeouts[timeouts.length - 1].ms === 250);
    timeouts[timeouts.length - 1].fn();
    session = made[made.length - 1];
    session.onstart();
    clock.now += 300;
    session.onend();
    timeouts[timeouts.length - 1].fn();
    made[made.length - 1].onresult({ resultIndex: 0, results: [] });
    made[made.length - 1].onstart();
    clock.now += 300;
    made[made.length - 1].onend();
    check("recognized speech resets the wait (next young death waits 500 ms, not more)", timeouts[timeouts.length - 1].ms === 500);
    looping.start(); // Stop
    looping.start(); // Start again
    made[made.length - 1].onstart();
    check("pressing Start again clears the count", badge() === "● listening");
    const throwing = runTranscribe({});
    made.length = 0;
    FakeRecognizer.failStart = true;
    throwing.start();
    FakeRecognizer.failStart = false;
    check("a start() that throws is named in the badge", /start failed: InvalidStateError/.test(badge()));
    check("a start() that throws still schedules the next try", timeouts.length === 1 && timeouts[0].ms === 500);

    console.log("\nTell the room (stakeholder suggestion 2, adopted 2026-12-07: people without the extension were never told):");
    const copied = [];
    const clipboardOk = { clipboard: { writeText: (text) => { copied.push(text); return { then: (ok) => ok() }; } } };
    const telling = runTranscribe(clipboardOk);
    const tell = box.querySelector(".sdz-tx-tell");
    check("the panel has a Tell-the-room button wired to a click", typeof tell.on_click === "function");
    check("before Start the button is shown but cannot be clicked", tell.disabled === true && tell.hidden === false);
    if (typeof tell.on_click === "function") tell.on_click();
    check("a click before Start copies nothing", copied.length === 0);
    telling.start();
    check("after Start the button can be clicked", tell.disabled === false);
    tell.on_click();
    const notice = telling.win.SDZTranscribe.callNotice || "";
    check("one click puts the notice sentence on the clipboard", copied.length === 1 && copied[0] === notice && notice.length > 0);
    check("the sentence says it is a transcript, from the microphone, sent to Google", /transcrib/i.test(notice) && /microphone/i.test(notice) && /Google/.test(notice));
    check("the button confirms the copy and says where to paste", /Copied/.test(tell.textContent) && /Skool's chat/.test(tell.textContent));
    check("the sentence itself is never sent; only the existing tx-status notice goes out", shown.sent.every((m) => m.kind === "tx-status" && JSON.stringify(m).indexOf(notice) < 0));
    const blocked = { clipboard: { writeText: () => ({ then: (ok, bad) => bad(new Error("denied")) }) } };
    telling.start(); // Stop
    check("after Stop the button cannot be clicked again", tell.disabled === true);
    runTranscribe(blocked).start();
    box.querySelector(".sdz-tx-tell").on_click();
    check("a blocked clipboard shows the sentence to copy by hand", shown.interim.indexOf(notice) >= 0 && /Clipboard blocked/.test(shown.interim));

    console.log("\nTell the room can be switched off (operator 2026-12-07: offered by default, a tick box turns it off, remembered):");
    const stored = {};
    globalThis.chrome = { storage: { sync: { set: (obj) => Object.assign(stored, obj), get: (key, cb) => cb({ [key]: stored[key] }) } } };
    copied.length = 0;
    const optional = runTranscribe(clipboardOk);
    const showBox = box.querySelector(".sdz-tx-tell-show");
    check("the tick box starts ticked and the button is shown", showBox.checked === true && box.querySelector(".sdz-tx-tell").hidden === false);
    showBox.checked = false;
    showBox.on_change({ target: showBox });
    check("unticking hides the button", box.querySelector(".sdz-tx-tell").hidden === true);
    check("unticking is remembered for the next call", stored.sdzShowTellRoom === false);
    optional.start();
    box.querySelector(".sdz-tx-tell").on_click();
    check("a hidden button copies nothing even while transcribing", copied.length === 0);
    runTranscribe(clipboardOk);
    check("the next call starts with the button hidden (remembered choice)", box.querySelector(".sdz-tx-tell").hidden === true && box.querySelector(".sdz-tx-tell-show").checked === false);
    delete globalThis.chrome;
  }

  console.log("\nJoin room hint (live 2026-12-07: Join room clicked on two computers with one Skool account):");
  {
    const panelSrcHint = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    const hint = (panelSrcHint.match(/<div class="sdz-join-hint">([\s\S]*?)<\/div>/) || [])[1] || "";
    check("a hint sits right under the Join room button", /sdz-join"[^>]*>Join room<\/button>\s*<\/div>\s*<div class="sdz-join-hint">/.test(panelSrcHint));
    check("the hint says automatic connecting needs different Skool accounts", /different Skool accounts/.test(hint));
    check("the hint sends a same-account user to Connect by code", /Same account/.test(hint) && /Connect by code/.test(hint));
    check("the code steps say not to click Join room", /same passphrase<\/strong> in the box above\. Do not click Join room\./.test(panelSrcHint));
  }

  console.log("\nNotice colours (live 2026-11-20: 'A member connected' rendered red italic, like an error):");
  {
    const panelSrc = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    const panelCss = fs.readFileSync(path.join(__dirname, "..", "content", "panel.css"), "utf8");
    const rule = (selector) => {
      const at = panelCss.indexOf(selector + " {");
      return at < 0 ? "" : panelCss.slice(at, panelCss.indexOf("}", at));
    };
    const neutralRule = rule("#skool-dropzone-panel .sdz-msg-system");
    const warnRule = rule("#skool-dropzone-panel .sdz-msg-system.sdz-msg-warn");
    check("plain notices are not red", neutralRule.length > 0 && !/#991b1b/.test(neutralRule));
    check("problem notices are red", /color:\s*#991b1b/.test(warnRule));
    check("warn flag reaches the element class", /msg\.warn \? " sdz-msg-warn" : ""/.test(panelSrc));
    check("'A member connected' is a plain notice", /kind: "system", body: `A member connected/.test(panelSrc));
    check("'A member left' is a plain notice", /kind: "system", body: `A member left/.test(panelSrc));
    check("undecryptable message is a problem notice", /kind: "system", warn: true, body: "A message arrived that couldn't be decrypted/.test(panelSrc));
    check("too-large file is a problem notice", /kind: "system", warn: true, body: `"\$\{item\.name\}" is too large/.test(panelSrc));
  }

  console.log("\nWhiteboard selected colour (U6 — the mark must be visible on every swatch, white included):");
  {
    const wbSrc = fs.readFileSync(path.join(__dirname, "..", "content", "whiteboard.js"), "utf8");
    const wbCss = fs.readFileSync(path.join(__dirname, "..", "content", "whiteboard.css"), "utf8");
    const at = wbCss.indexOf(".sdz-wb-swatch.sdz-wb-active {");
    const activeRule = at < 0 ? "" : wbCss.slice(at, wbCss.indexOf("}", at));
    check("board marks the starting colour when it opens", /wireDraw\(\);\s*\n\s*markActive\(tb\);/.test(wbSrc));
    check("selected swatch has a ring that is not white-only", /box-shadow:[^;]*#60a5fa/.test(activeRule));
  }

  console.log("\nTranscript file states its limits (stakeholder review 2026-11-28):");
  {
    const txSrc = fs.readFileSync(path.join(__dirname, "..", "content", "transcribe.js"), "utf8");
    const downloadBody = txSrc.slice(txSrc.indexOf("function download()"), txSrc.indexOf("window.SDZTranscribe ="));
    check("saved .txt says it is one microphone", /one participant's microphone/.test(downloadBody));
    check("saved .txt says names are approximate", /Names come from Skool\\'s speaker highlight and are approximate/.test(downloadBody));
    check("saved .txt says the audio went to Google", /sent to Google's speech service/.test(downloadBody));
    check("the limits are part of the file header", /const header = `[^`]*\$\{limits\}/.test(downloadBody));
  }

  console.log("\nMeeting archive (buildArchiveHtml — pure builder; download click is browser-test-owed):");
  {
    const aSrc = fs.readFileSync(path.join(__dirname, "..", "content", "archive.js"), "utf8");
    vm.runInThisContext(aSrc, { filename: "archive.js" });
    const A = globalThis.window.SDZArchive;
    check("SDZArchive exposed with pure builder", !!A && typeof A.buildArchiveHtml === "function");

    const html = A.buildArchiveHtml({
      room: "meet-42",
      generatedAt: 1789000000000,
      messages: [
        { kind: "text", body: "<script>alert(1)</script>", ts: 1789000000000, mine: false },
        { kind: "file", body: "notes<img src=x onerror=alert(2)>.pdf", meta: "1.2 MB", ts: 1789000001000, mine: true },
        { kind: "system", body: "A member connected (1 now in the room)." },
      ],
      transcript: [{ ts: 1789000002000, text: "hello \"quoted\" & <b>bold</b>" }],
      whiteboardPng: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
      files: [{ name: "notes<img src=x onerror=alert(2)>.pdf", meta: "1.2 MB" }],
    });
    check("archive is a complete html document", /^<!doctype html>/.test(html) && /<\/html>>?\s*$/.test(html));
    check("peer chat body is XSS-escaped", !html.includes("<script>alert(1)") && html.includes("&lt;script&gt;alert(1)"));
    check("peer file name is XSS-escaped (both sections)", !html.includes("<img src=x onerror") && (html.match(/&lt;img src=x onerror/g) || []).length >= 2);
    check("transcript text escaped", html.includes("&quot;quoted&quot; &amp; &lt;b&gt;bold&lt;/b&gt;"));
    check("valid whiteboard dataURL embedded", html.includes('src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="'));
    check("all sections present", html.includes("<h2>Chat</h2>") && html.includes("<h2>Transcript</h2>") && html.includes("<h2>Whiteboard</h2>") && html.includes("<h2>Files shared</h2>"));

    const htmlBad = A.buildArchiveHtml({ room: "r", whiteboardPng: 'javascript:alert(1)" onload="x', messages: [{ kind: "text", body: "hi", ts: 1 }] });
    check("non-PNG-dataURL whiteboard value rejected", !htmlBad.includes("javascript:alert") && !htmlBad.includes("<h2>Whiteboard</h2>"));
    const htmlEmpty = A.buildArchiveHtml({ room: "r" });
    check("empty sections omitted", !htmlEmpty.includes("<h2>Chat</h2>") && !htmlEmpty.includes("<h2>Transcript</h2>") && !htmlEmpty.includes("<h2>Files shared</h2>"));
  }

  // --- U8 roster: selectors + loud failure (fake DOM, no jsdom dependency) ---
  {
    const R = require(path.join(__dirname, "..", "content", "roster.js"));
    const el = (cls, kids = [], text = "", attrs = {}) => ({
      cls, kids, children: kids, textContent: text,
      matches(sel) {
        return sel.split(",").some((x) => {
          x = x.trim();
          if (x.startsWith("[class*=")) return cls.includes(x.slice(9, -2));
          // Bare attribute-presence chains, e.g. [data-columns][data-rows][data-ratio]
          const attrNames = x.match(/^(\[[a-z-]+\])+$/) && x.slice(1, -1).split("][");
          if (attrNames) return attrNames.every((a) => a in attrs);
          return x === "." + cls;
        });
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => n.kids.forEach((k) => { if (k.matches(sel)) out.push(k); walk(k); });
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    });
    const tile = (name) => el("str-video__participant-view", name == null ? [] : [el("str-video__participant-details__name", [], name)]);
    const r1 = R.read(el("root", [tile("Mark Kashef"), tile("  Ty   Wells "), tile("Mark Kashef"), tile(null)]));
    check("roster: tile names read, whitespace cleaned, deduped in order", JSON.stringify(r1.names) === JSON.stringify(["Mark Kashef", "Ty Wells"]));
    check("roster: tiles-only result is flagged partial (pagination)", r1.source === "video-tiles" && r1.partial === true && /may miss people/.test(R.describe(r1)));
    check("roster: unnamed tile counted, not silently dropped", r1.unnamed === 1 && /1 entry had no readable name/.test(R.describe(r1)));
    const listItem = (name) => el("str-video__participant-listing-item", [el("str-video__participant-details__name", [], name)]);
    const r2 = R.read(el("root", [tile("Mark Kashef"), listItem("Mark Kashef"), listItem("Holger Morlok"), listItem("Clevette Coombs")]));
    check("roster: People list preferred over tiles, not partial", r2.source === "people-list" && r2.names.length === 3 && r2.partial === false);
    // NEGATIVE: Skool restyled - tiles present, no known name element. Must say so loudly.
    const r3 = R.read(el("root", [el("str-video__participant-view", [el("some-new-label", [], "Mark")]), el("str-video__participant-view")]));
    check("roster NEGATIVE: stale selector reads as 'out of date', never as an empty roster", r3.source === "none" && r3.names.length === 0 && /out of date/.test(R.describe(r3)) && /found 2/.test(R.describe(r3)));
    const r4 = R.read(el("root", []));
    check("roster NEGATIVE: no tiles at all says so", r4.source === "none" && /no participant tiles/.test(R.describe(r4)));
    // Agora generation (live chain 2026-11-20): grid[data-*] > tile wrapper > tile > label.sc-3feb84fe-4 > span
    const gridAttrs = { "data-columns": "2", "data-rows": "1", "data-ratio": "4:3" };
    const agoraTile = (name, labelCls = "sc-3feb84fe-4 llFgYO") =>
      el("sc-10c7f5d7-2 SbqmC", [el("sc-3feb84fe-0 kFrJTv", name == null ? [] : [el(labelCls, [el("span", [], name)], name)])]);
    const r5 = R.read(el("root", [el("sc-10c7f5d7-0 Wdaxo", [agoraTile("Holger Morlok"), agoraTile(" Ty  Wells")], "", gridAttrs)]));
    check("roster AGORA: names read from grid tiles via the label component class", JSON.stringify(r5.names) === JSON.stringify(["Holger Morlok", "Ty Wells"]) && r5.source === "video-tiles" && r5.tileCount === 2);
    // NEGATIVE: Skool rebuilt the label component (new sc- id) - tiles still found, names not: must say out of date.
    const r6 = R.read(el("root", [el("sc-10c7f5d7-0 Wdaxo", [agoraTile("Holger Morlok", "sc-99999999-4 zzz")], "", gridAttrs)]));
    check("roster AGORA NEGATIVE: renamed label reads 'out of date' with the tile count", r6.source === "none" && /out of date/.test(R.describe(r6)) && /found 1/.test(R.describe(r6)));
    // NEGATIVE: a div with only SOME of the data attributes is not the grid.
    const r7 = R.read(el("root", [el("x", [agoraTile("Holger Morlok")], "", { "data-columns": "1" })]));
    check("roster AGORA NEGATIVE: partial data-attribute match is not a grid", r7.source === "none" && r7.tileCount === 0);
    const panelSrcA = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    check("call detection: Agora grid selector + lobby JOIN CALL guard wired", /CALL_ROOT_SELECTOR = "[^"]*\[data-columns\]\[data-rows\]\[data-ratio\]/.test(panelSrcA) && /!lobbyJoinButtonVisible\(\)/.test(panelSrcA));
    // Connect-by-code in the PANEL (source-level wiring; the real handshake needs two browsers).
    const fnBody = (name) => (panelSrcA.split("function " + name + "(")[1] || "").split("\n  }\n")[0];
    check("codes wired: three buttons in the panel, each with its handler",
      ["sdz-code-create", "sdz-code-use", "sdz-code-copy"].every((c) => panelSrcA.includes(`class="${c} `) || panelSrcA.includes(`class="${c}"`)) &&
      /sdz-code-create"\)\.addEventListener\("click", onCodeCreate\)/.test(panelSrcA) &&
      /sdz-code-use"\)\.addEventListener\("click", onCodeUse\)/.test(panelSrcA) &&
      /sdz-code-copy"\)\.addEventListener\("click", onCodeCopy\)/.test(panelSrcA));
    check("codes use the tested handshake (SDZManual create/accept/answer + decode before acting)",
      /SDZManual\.createOffer/.test(fnBody("onCodeCreate")) && /SDZManual\.acceptOffer/.test(fnBody("onCodeUse")) &&
      /SDZManual\.acceptAnswer/.test(fnBody("onCodeUse")) && /decodeConnectCode/.test(fnBody("onCodeUse")));
    // NEGATIVE: no passphrase, no code (a blank one would key the room off the public meeting id).
    const passFn = fnBody("codePassphrase");
    check("codes NEGATIVE: blank passphrase refuses with a message, returns null",
      /if \(!pass\)/.test(passFn) && /return null/.test(passFn) && /passphrase first/.test(passFn) &&
      /pass === null\) return/.test(fnBody("onCodeCreate")) && /pass === null\) return/.test(fnBody("onCodeUse")));
    check("codes: a pair that never connects is told so (timeout), not left on 'Connecting…'",
      /failIfStillAlone\(peersBefore\)/.test(fnBody("onCodeUse")) && /CODE_FAIL_AFTER_MS/.test(fnBody("failIfStillAlone")));
    const manA = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8")).content_scripts[0].js;
    check("codes: manual-signal.js loads before panel.js", manA.indexOf("content/manual-signal.js") > -1 && manA.indexOf("content/manual-signal.js") < manA.indexOf("content/panel.js"));
    const csv = R.toCSV(['=HYPERLINK("x")', 'Ann "A" B'], "2026-10-31T12:00:00Z");
    check("roster CSV: formula injection neutralised + quotes doubled", csv.includes(`"'=HYPERLINK(""x"")"`) && csv.includes('"Ann ""A"" B"'));
    const panelSrcR = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    const manR = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
    const jsR = manR.content_scripts[0].js;
    const copyFn = (panelSrcR.split("function copyNames")[1] || "").split("function saveArchive")[0];
    check("roster wired: loaded before panel.js + button + handler", jsR.indexOf("content/roster.js") > -1 && jsR.indexOf("content/roster.js") < jsR.indexOf("content/panel.js") && panelSrcR.includes("sdz-names-btn") && copyFn.length > 0);
    check("roster local-only: copyNames never touches the transport", copyFn.length > 0 && !/SDZTransport|\.send\(/.test(copyFn));
  }

  // --- automatic connecting over Skool's call channel (protocol only; fake bus + fake handshake) ---
  {
    const A = require(path.join(__dirname, "..", "content", "auto-connect.js"));
    // A fake Skool channel: publish delivers to every OTHER member, in order, asynchronously.
    function makeBus() {
      const members = [];
      const log = [];
      return {
        log,
        join(id, onMsg) { members.push({ id, onMsg }); },
        publishFrom(id) {
          return (payload) => {
            log.push({ from: id, msg: JSON.parse(payload) });
            members.filter((m) => m.id !== id).forEach((m) => setImmediate(() => m.onMsg(payload, id)));
          };
        },
      };
    }
    // Fake handshake: an offer code names its maker, an answer names both sides.
    function makeManual(myId, links) {
      return {
        offer: async (peer) => `SDZ1.offer:${myId}>${peer}`,
        accept: async (peer, code) => {
          if (code !== `SDZ1.offer:${peer}>${myId}`) throw new Error("wrong offer " + code);
          return `SDZ1.answer:${myId}>${peer}`;
        },
        finish: async (peer, code) => {
          if (code !== `SDZ1.answer:${peer}>${myId}`) throw new Error("wrong answer " + code);
          links.push([myId, peer].sort().join("-"));
        },
      };
    }
    const settle = () => new Promise((r) => setTimeout(r, 30));
    async function room(members, tagOf, order) {
      const bus = makeBus();
      const links = [];
      const nodes = {};
      for (const id of members) {
        nodes[id] = A.create({ myId: id, tag: tagOf(id), publish: bus.publishFrom(id), manual: makeManual(id, links) });
        bus.join(id, (p, from) => nodes[id].handle(p, from));
      }
      for (const id of order || members) { nodes[id].hello(); await settle(); }
      await settle();
      return { bus, links: [...new Set(links)].sort(), allLinks: links, nodes };
    }

    const r1 = await room(["u2", "u1"], () => "TAG");
    check("auto: two members with the same passphrase connect (one link)", JSON.stringify(r1.links) === '["u1-u2"]');
    const offers1 = r1.bus.log.filter((x) => x.msg.t === "offer");
    check("auto: exactly ONE side offers, the lower id (no glare)", offers1.length === 1 && offers1[0].from === "u1");

    // Both say hello at the same moment (no settle in between) - still one offer, one link.
    const busG = makeBus(); const linksG = []; const nG = {};
    for (const id of ["u1", "u2"]) { nG[id] = A.create({ myId: id, tag: "T", publish: busG.publishFrom(id), manual: makeManual(id, linksG) }); busG.join(id, (p, f) => nG[id].handle(p, f)); }
    nG.u1.hello(); nG.u2.hello(); await settle(); await settle();
    check("auto: simultaneous hello still gives one offer and one link", busG.log.filter((x) => x.msg.t === "offer").length === 1 && linksG.length === 1);

    const r3 = await room(["a", "b", "c"], () => "T");
    check("auto: three members form a full mesh (3 links)", JSON.stringify(r3.links) === '["a-b","a-c","b-c"]');
    check("auto: no pair is offered twice in a 3-mesh", r3.bus.log.filter((x) => x.msg.t === "offer").length === 3);

    // NEGATIVE: different passphrase (= different tag) never gets an offer.
    const r4 = await room(["a", "b"], (id) => (id === "a" ? "TAG-1" : "TAG-2"));
    check("auto NEGATIVE: different passphrase -> no offer, no link", r4.links.length === 0 && r4.bus.log.every((x) => x.msg.t === "hello"));

    // NEGATIVE: a message addressed to someone else is ignored.
    const linksX = [];
    let offeredToMe = 0;
    const victim = A.create({ myId: "z", tag: "T", publish: () => {}, manual: { offer: async () => "", accept: async () => { offeredToMe++; return "x"; }, finish: async () => {} } });
    await victim.handle(JSON.stringify({ v: 1, t: "offer", tag: "T", to: "someone-else", code: "SDZ1.x" }), "a");
    check("auto NEGATIVE: an offer addressed to someone else is ignored", offeredToMe === 0 && victim.peers.size === 0);

    // NEGATIVE: malformed, wrong version, oversized code, own echo.
    const bad = [
      ["not json", "a"],
      [JSON.stringify({ v: 2, t: "hello", tag: "T" }), "a"],
      [JSON.stringify({ v: 1, t: "offer", tag: "T", to: "z", code: "x".repeat(A.MAX_CODE + 1) }), "a"],
      [JSON.stringify({ v: 1, t: "hello", tag: "T" }), "z"],
    ];
    for (const [p, f] of bad) await victim.handle(p, f);
    check("auto NEGATIVE: malformed / wrong version / oversized / own echo all ignored", offeredToMe === 0 && victim.peers.size === 0);

    // An answer nobody asked for must not complete anything.
    let finished = 0;
    const lone = A.create({ myId: "b", tag: "T", publish: () => {}, manual: { offer: async () => "c", accept: async () => "a", finish: async () => { finished++; } } });
    await lone.handle(JSON.stringify({ v: 1, t: "answer", tag: "T", to: "b", code: "SDZ1.y" }), "a");
    check("auto NEGATIVE: an unrequested answer completes nothing", finished === 0);

    const panelSrcB = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    const manB = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
    const mainWorld = manB.content_scripts.find((c) => c.world === "MAIN");
    const iso = manB.content_scripts[0].js;
    check("auto wired: bridge runs in the page world on /live/ only; auto-connect loads before panel",
      !!mainWorld && JSON.stringify(mainWorld.js) === '["content/skool-bridge.js"]' && mainWorld.matches.every((m) => m.includes("/live/")) &&
      iso.indexOf("content/auto-connect.js") > -1 && iso.indexOf("content/auto-connect.js") < iso.indexOf("content/panel.js"));
    check("auto wired: Join room with a passphrase uses the Skool channel, and says so when it is missing",
      /if \(passphrase\) \{[\s\S]*?skoolBus\.id[\s\S]*?Connect by code[\s\S]*?startAuto\(passphrase\)/.test(panelSrcB));
    const bridgeSrc = fs.readFileSync(path.join(__dirname, "..", "content", "skool-bridge.js"), "utf8");
    check("bridge: only ever subscribes to and publishes on our own topic",
      /const TOPIC = "sdz"/.test(bridgeSrc) && (bridgeSrc.match(/\.onMessage\(/g) || []).length === 1 && /onMessage\(TOPIC,/.test(bridgeSrc) &&
      (bridgeSrc.match(/\.publish\(/g) || []).length === 1 && /publish\(TOPIC,/.test(bridgeSrc));
  }

  // --- Names from Skool's call data (via the bridge) ---
  {
    const R2 = require(path.join(__dirname, "..", "content", "roster.js"));
    const call = [{ uid: "a", name: "Holger  Morlok" }, { uid: "b", name: "Ty Wells" }, { uid: "c", name: "" }];
    const tilesOnly = { querySelectorAll: () => [] };
    const rc = R2.read(tilesOnly, call);
    check("names: call data is used first, cleaned, complete (not partial)",
      rc.source === "call-data" && JSON.stringify(rc.names) === '["Holger Morlok","Ty Wells"]' && rc.partial === false && rc.unnamed === 1 &&
      /everyone in the call/.test(R2.describe(rc)) && !/may miss people/.test(R2.describe(rc)));
    // NEGATIVE: an empty or nameless call list must not hide the tile fallback.
    const rEmpty = R2.read(tilesOnly, []);
    const rNameless = R2.read(tilesOnly, [{ uid: "x", name: "" }]);
    check("names NEGATIVE: empty / nameless call data falls back to the page, never reports 'nobody'",
      rEmpty.source === "none" && rNameless.source === "none" && /no participant tiles/.test(R2.describe(rNameless)));
    const bsrc = fs.readFileSync(path.join(__dirname, "..", "content", "skool-bridge.js"), "utf8");
    const postRosterFn = (bsrc.split("function postRoster(")[1] || "").split("\n  }\n")[0];
    check("bridge: only uid + name leave the page world; screen-share entries dropped",
      /list\.push\(\{ uid: [^}]*name \}\)/.test(postRosterFn) && /indexOf\("screen-"\) === 0\) continue/.test(postRosterFn) && !/email|metadata/.test(postRosterFn));
    const psrc = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    check("names wired: panel stores the bridge roster and passes it to Names",
      /d\.type === "sdz-roster"/.test(psrc) && /SDZRoster\.read\(document, skoolRoster\)/.test(psrc));
  }

  // --- layout: side, width, SDZ button position (U9 + U1) ---
  {
    const Lay = require(path.join(__dirname, "..", "content", "layout.js"));
    check("layout: width clamps to [300, min(900, 70% of window)]",
      Lay.clampWidth(100, 1920) === 300 && Lay.clampWidth(5000, 1920) === 900 && Lay.clampWidth(800, 1000) === 700 && Lay.clampWidth(420, 1920) === 420);
    check("layout NEGATIVE: garbage width falls back to the default, never NaN",
      Lay.clampWidth("wide", 1920) === 360 && Lay.clampWidth(undefined, 1920) === 360 && Lay.clampWidth(NaN, 400) === 300);
    const size = { width: 44, height: 28 };
    const p1 = Lay.clampMarker({ x: 3000, y: -50 }, size, { width: 1280, height: 720 });
    check("layout: SDZ button stored off-screen is pulled back fully inside", p1.x === 1280 - 44 - 6 && p1.y === 6);
    check("layout NEGATIVE: no stored position means CSS default (null), not 0,0",
      Lay.clampMarker(null, size, { width: 1280, height: 720 }) === null && Lay.clampMarker({ x: "a", y: 1 }, size, { width: 1280, height: 720 }) === null);
    check("layout: drag width follows the inner edge on both sides",
      Lay.widthFromDrag("right", 1500, 1920) === 420 && Lay.widthFromDrag("left", 420, 1920) === 420);
    check("layout: a small wobble is a click, a real move is a drag", !Lay.isDrag(3, -4) && Lay.isDrag(5, 0) && Lay.isDrag(0, -5));
    const n = Lay.normalize({ side: "top", width: 99999, marker: { x: 10, y: 20 } }, { width: 1000, height: 700 });
    check("layout NEGATIVE: unknown side becomes right; stored width re-clamped", n.side === "right" && n.width === 700 && n.marker.x === 10);
    const pSrc = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    const mjs = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8")).content_scripts[0].js;
    check("layout wired: dock button, grip, draggable marker; a drag does not also toggle",
      /sdz-dock"\)\.addEventListener\("click", onDockToggle\)/.test(pSrc) && /sdz-grip"\)\.addEventListener\("pointerdown", onGripPointerDown\)/.test(pSrc) &&
      /addEventListener\("click", onMarkerClick\)/.test(pSrc) && /if \(markerJustDragged\) \{[\s\S]*?return;/.test(pSrc) &&
      mjs.indexOf("content/layout.js") > -1 && mjs.indexOf("content/layout.js") < mjs.indexOf("content/panel.js"));
  }

  console.log("\nSpeaker names from Skool's yellow frame (speaker.js, ROADMAP U2 first slice):");
  {
    const Sp = require(path.join(__dirname, "..", "content", "speaker.js"));
    check("speaker: Skool-style yellow/amber reads as the frame",
      Sp.isFrameColor("rgb(250, 204, 21)") && Sp.isFrameColor("rgba(253, 224, 71, 1)") && Sp.isFrameColor("rgb(245 158 11)"));
    check("speaker NEGATIVE: grey, white, red, green, black and transparent yellow are NOT the frame",
      !Sp.isFrameColor("rgb(128, 128, 128)") && !Sp.isFrameColor("rgb(255, 255, 255)") && !Sp.isFrameColor("rgb(239, 68, 68)") &&
      !Sp.isFrameColor("rgb(34, 197, 94)") && !Sp.isFrameColor("rgb(0, 0, 0)") && !Sp.isFrameColor("rgba(250, 204, 21, 0)") && !Sp.isFrameColor("none"));
    check("speaker: a yellow ring inside a multi-colour box-shadow counts; 'none' does not",
      Sp.shadowHasFrame("rgba(0, 0, 0, 0.2) 0px 1px 2px 0px, rgb(250, 204, 21) 0px 0px 0px 3px") && !Sp.shadowHasFrame("none") && !Sp.shadowHasFrame("rgba(0, 0, 0, 0.2) 0px 1px 2px 0px"));
    const S = (t, ...names) => ({ t, names });
    const one = Sp.attributeSamples([S(1000, "Mark"), S(1300, "Mark"), S(1600, "Mark"), S(1900)], 1000, 2000);
    check("speaker: one person holding the frame gets the line", one.name === "Mark" && one.label === "Mark");
    const split = Sp.attributeSamples([S(1000, "Mark"), S(1300, "Lutfiya"), S(1600, "Mark"), S(1900, "Lutfiya")], 1000, 2000);
    check("speaker NEGATIVE: a 50/50 split is 'unclear' with both candidates, never a guessed name",
      split.name === null && split.label.indexOf("(speaker unclear: ") === 0 && split.candidates.indexOf("Mark") > -1 && split.candidates.indexOf("Lutfiya") > -1);
    const both = Sp.attributeSamples([S(1000, "Mark", "Lutfiya"), S(1300, "Mark", "Lutfiya")], 1000, 2000);
    check("speaker NEGATIVE: two people framed at once is 'unclear'", both.name === null && both.candidates.length === 2);
    const none = Sp.attributeSamples([S(1000), S(1300)], 1000, 2000);
    check("speaker NEGATIVE: nobody framed is '(speaker unclear)', no name", none.name === null && none.label === "(speaker unclear)");
    const stale = Sp.attributeSamples([S(1000, "Old"), S(9800, "Glen"), S(9900, "Glen")], 10000, 11000);
    check("speaker: samples long before the utterance don't count; a short lead before it does", stale.name === "Glen" && stale.candidates.indexOf("Old") === -1);
    // Fake DOM for the label walk: strip > [tileA > [overlayA, innerA > labelA], tileB > [innerB > labelB]]
    const mk = (tag, style, kids) => {
      const n = { tag, style: style || {}, children: kids || [], parentElement: null };
      n.children.forEach((k) => (k.parentElement = n));
      n.contains = (x) => { for (let c = x; c; c = c.parentElement) if (c === n) return true; return false; };
      return n;
    };
    const YELLOW = { borderTopWidth: "3px", borderTopStyle: "solid", borderTopColor: "rgb(250, 204, 21)" };
    const build = (overlayStyle, pseudoOnTile) => {
      const labelA = mk("span"), labelB = mk("span");
      const tileA = mk("div", {}, [mk("div", overlayStyle), mk("div", {}, [labelA])]);
      if (pseudoOnTile) tileA.pseudo = { "::after": YELLOW };
      const tileB = mk("div", {}, [mk("div", {}, [labelB])]);
      const strip = mk("div", {}, [tileA, tileB]);
      const cs = (el, ps) => (ps ? (el.pseudo && el.pseudo[ps]) || null : el.style);
      return { labels: [{ name: "Mark", el: labelA }, { name: "Glen", el: labelB }], cs };
    };
    const w1 = build(YELLOW, false);
    const r1 = Sp.framedNames(w1.labels, w1.cs);
    check("speaker walk: a frame drawn as a sibling overlay inside the tile is found", r1.framed.length === 1 && r1.framed[0] === "Mark");
    check("speaker walk NEGATIVE: the neighbour is NOT credited with Mark's frame (climb stops at the box holding two names)",
      r1.framed.indexOf("Glen") === -1);
    const w2 = build({}, true);
    check("speaker walk: a frame drawn on ::after is found", Sp.framedNames(w2.labels, w2.cs).framed.join() === "Mark");
    const w3 = build({ borderTopWidth: "3px", borderTopStyle: "solid", borderTopColor: "rgb(128, 128, 128)" }, false);
    check("speaker walk NEGATIVE: a grey border is no frame -> nobody", Sp.framedNames(w3.labels, w3.cs).framed.length === 0);
    const R3 = require(path.join(__dirname, "..", "content", "roster.js"));
    const txS = fs.readFileSync(path.join(__dirname, "..", "content", "transcribe.js"), "utf8");
    const mjs2 = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8")).content_scripts[0].js;
    check("speaker wired: roster exports nameOf; speaker.js loads after roster.js, before panel.js",
      typeof R3.nameOf === "function" && mjs2.indexOf("content/speaker.js") > mjs2.indexOf("content/roster.js") && mjs2.indexOf("content/speaker.js") < mjs2.indexOf("content/panel.js"));
    check("speaker wired: lines carry a speaker, sampling starts with Start and stops on both stop paths, .txt prints 'Name: text'",
      txS.includes('speaker: who ? who.label : ""') && /broadcastStatus\(true\);\s*\n\s*speakerStart\(\)/.test(txS) &&
      (txS.match(/speakerStop\(\);/g) || []).length >= 2 && txS.includes('l.speaker ? l.speaker + ": " : ""'));
    check("speaker NEGATIVE: the transport still never carries transcript content or names (F2 stays true)",
      !/send\(\{[^}]*(body|text|transcript|line|speaker)/.test(txS));
    const html3 = globalThis.window.SDZArchive.buildArchiveHtml({
      room: "r",
      attendance: { names: ["Mark Kashef", "<b>x</b>"], note: "2 name(s) from Skool's call data (everyone in the call)." },
      messages: [{ kind: "system", note: true, body: "Nothing to archive yet" }, { kind: "text", body: "hello", ts: 1 }],
    });
    check("archive: attendance section lists every name, escaped, with its count",
      html3.includes("Who was in the call (2, when saved)") && html3.includes("<li>Mark Kashef</li>") && html3.includes("<li>&lt;b&gt;x&lt;/b&gt;</li>"));
    check("archive NEGATIVE: panel notices (note:true) never land in the saved chat",
      !html3.includes("Nothing to archive yet") && html3.includes("hello"));
    check("archive NEGATIVE: no attendance given = no attendance section (never an empty list)",
      !globalThis.window.SDZArchive.buildArchiveHtml({ room: "r", messages: [{ kind: "text", body: "a", ts: 1 }] }).includes("Who was in the call"));
    const pSrc3 = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    check("archive wired: panel sends attendance + only non-note messages; both panel notices are marked note:true",
      /messages: content,\s*\n\s*attendance,/.test(pSrc3) && (pSrc3.match(/kind: "system", note: true/g) || []).length === 2);
    const pSrc2 = fs.readFileSync(path.join(__dirname, "..", "content", "panel.js"), "utf8");
    check("panel version label NEGATIVE: no hand-typed version string; it reads the manifest",
      !/sdz-version">v\d/.test(pSrc2) && /sdz-version">v\$\{sdzVersion\(\)\}/.test(pSrc2) && pSrc2.includes("chrome.runtime.getManifest().version"));
    const html2 = globalThis.window.SDZArchive.buildArchiveHtml({ room: "r", messages: [], transcript: [{ ts: 1789000002000, text: "hi", speaker: "<img src=x>" }] });
    check("speaker: archive shows the name, escaped", html2.includes("<b>&lt;img src=x&gt;:</b> hi") && !html2.includes("<img src=x>"));
  }

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  if (fail) {
    console.log("FAILURES:", fails.join("; "));
    process.exit(1);
  }
})();
