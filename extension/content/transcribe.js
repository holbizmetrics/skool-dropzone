// === skool-dropzone — live transcription (v0, mic-based) ===
// Uses Chrome's built-in Web Speech API (webkitSpeechRecognition).
//
// Honest scope of v0:
//  - It transcribes what YOUR MICROPHONE hears. Your own speech is reliable;
//    other participants are only picked up if their audio plays through
//    speakers the mic can hear (headphones = you-only).
//  - Chrome's recognizer streams the mic audio to Google's speech service.
//    That is OUTSIDE the room's E2EE — the transcript itself never touches
//    the transport, but the raw audio goes to Google. The UI says so.
//  - F2 (SECURITY-AUDIT-VERIFICATION 2026-07-19): the ROOM must see it too,
//    not just the operator running it — other participants' speech can reach
//    Google via this feature. The ONLY thing that ever crosses the transport
//    is a tiny tx-status on/off frame (consent visibility); transcript
//    content never does.
//  - Tab-audio capture of all participants (tabCapture + local Whisper) is
//    the planned v2 and deliberately not attempted here.
(() => {
  const PANEL_ID = "skool-dropzone-panel";
  const BOX_CLASS = "sdz-transcript";

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  let rec = null;
  let running = false; // user intent: keep transcribing (drives auto-restart)
  let lang = "en-US";
  const lines = []; // { ts, text, speaker }
  let segStart = null; // when the current utterance began (first result)
  let nowTimer = null; // refreshes the "Speaking now" line
  let startedAt = null;
  let visible = false; // box visibility survives panel DOM re-mounts
  // Operator 2026-12-07: the "Tell the room" button is offered by default and
  // can be switched off; the choice is remembered between calls.
  let showTell = true;
  const TELL_PREF_KEY = "sdzShowTellRoom";
  // Liveness (live-test finding 2026-07-29): the recognizer died mid-meeting
  // and the UI kept showing "recording". `running` is user INTENT — these
  // track what the recognizer is actually doing, and a watchdog restarts it
  // when it goes quiet without saying so.
  let lastEventAt = 0; // last sign of life from the recognizer
  let watchdog = null;
  const WATCHDOG_MS = 20000; // silence >20s with no recognizer event = stalled
  // Live-test finding 2026-11-30 (Brave, real call): the recognizer answered
  // every start with a "network" error and the panel said "retrying…" for the
  // whole meeting. Retrying a service that never answers is a promise we can't
  // keep, so after this many network errors in a row with no recognized text
  // in between, stop and say why.
  const NETWORK_ERROR_LIMIT = 3;
  let networkErrorsInARow = 0;
  // Live-test finding 2026-12-02 (Chrome, 12-person call, Skool had muted the
  // operator "because the call is large"): the badge flipped listening ->
  // restarting once a second for the whole call and no word was recognized,
  // while the same build worked alone in a room. Chrome's reason for ending
  // each session was thrown away, so the cause could not be read. Now every
  // end keeps its reason, the badge shows it with a restart count, and a
  // session that dies young makes the next wait longer instead of hammering.
  let restarts = 0; // automatic restarts since the user pressed Start
  let lastReason = ""; // Chrome's error code for the session that just ended
  let shownReason = ""; // what the badge says while restarting
  let sessionStartedAt = 0; // onstart time of the current session (0 = never started)
  const RETRY_MIN_MS = 250;
  const RETRY_MAX_MS = 8000;
  const SHORT_SESSION_MS = 2000; // a session shorter than this counts as dying young
  let retryDelay = RETRY_MIN_MS;
  const REASON_WORDS = {
    "audio-capture": "microphone unavailable",
    "no-speech": "heard nothing",
    aborted: "cut off",
    network: "no connection to the speech service",
    "language-not-supported": "language not supported",
    "bad-grammar": "recognizer setup error",
  };
  function describeReason(code) {
    if (!code) return "ended by Chrome, no reason given";
    return REASON_WORDS[code] ? `${REASON_WORDS[code]} (${code})` : code;
  }

  function isBraveBrowser() {
    return typeof navigator !== "undefined" && !!navigator.brave;
  }

  function giveUpMessage() {
    return isBraveBrowser()
      ? "Transcript stopped: Brave does not connect to the speech service this needs. Open the call in Chrome or Edge to transcribe."
      : "Transcript stopped: the speech service did not answer " + NETWORK_ERROR_LIMIT + " times in a row. Check your connection (or try Chrome or Edge) and press Start again.";
  }

  // Stakeholder review suggestion 2 (adopted 2026-12-07): people in the call
  // without the extension are never told about the transcript. One click puts
  // this sentence on the clipboard; the user pastes it into Skool's chat
  // themselves. Nothing is ever posted in their name.
  // WORDING: Claude's draft, waiting for the operator's own words.
  const CALL_NOTICE =
    "Heads up: I'm transcribing this call with a browser extension. It hears my microphone, " +
    "and the audio goes to Google's speech service. Tell me if you'd rather I turn it off.";

  function panel() {
    return document.getElementById(PANEL_ID);
  }

  function ensureBox() {
    const p = panel();
    if (!p) return null;
    let box = p.querySelector(`.${BOX_CLASS}`);
    if (box) return box;
    box = document.createElement("div");
    box.className = BOX_CLASS;
    box.hidden = true;
    box.innerHTML = `
      <div class="sdz-tx-controls">
        <button type="button" class="sdz-btn sdz-tx-start">● Start</button>
        <select class="sdz-tx-lang" title="Recognition language">
          <option value="en-US">English</option>
          <option value="de-DE">Deutsch</option>
        </select>
        <button type="button" class="sdz-btn sdz-tx-download" disabled>⬇ Save .txt</button>
        <button type="button" class="sdz-btn sdz-tx-tell" disabled title="While the transcript runs: copy a sentence that tells the room you are transcribing. Paste it into Skool's chat yourself; nothing is posted for you.">📋 Tell the room</button>
        <span class="sdz-tx-state" hidden></span>
      </div>
      <label class="sdz-tx-tell-opt"><input type="checkbox" class="sdz-tx-tell-show" checked /> Show "Tell the room" button</label>
      <div class="sdz-tx-note">Mic-based: speakers on = others audible too; headphones = you only. Audio goes to Google for recognition (not E2EE). Names come from Skool's yellow speaker frame: approximate at speaker changes, "(speaker unclear)" when it can't tell.</div>
      <div class="sdz-tx-now" hidden></div>
      <div class="sdz-tx-lines" role="log" aria-live="polite"></div>
      <div class="sdz-tx-interim"></div>
    `;
    // Sits between the tools row and the messages list.
    const tools = p.querySelector(".sdz-tools");
    if (tools && tools.nextSibling) p.insertBefore(box, tools.nextSibling);
    else p.appendChild(box);

    box.querySelector(".sdz-tx-start").addEventListener("click", onStartStop);
    box.querySelector(".sdz-tx-lang").addEventListener("change", (e) => {
      lang = e.target.value;
      if (running) {
        // restart with the new language
        stopRec();
        startRec();
      }
    });
    box.querySelector(".sdz-tx-lang").value = lang;
    box.querySelector(".sdz-tx-download").addEventListener("click", download);
    box.querySelector(".sdz-tx-tell").addEventListener("click", copyNotice);
    box.querySelector(".sdz-tx-tell-show").addEventListener("change", (e) => {
      showTell = !!e.target.checked;
      saveTellPref();
      syncControls(box);
    });
    lines.forEach((l) => renderLine(box, l));
    syncControls(box);
    return box;
  }

  function toggle() {
    const box = ensureBox();
    if (!box) return;
    box.hidden = !box.hidden;
    visible = !box.hidden;
  }

  // Called by panel.js after Skool wipes the DOM and the panel is rebuilt:
  // recognition (rec/running/lines) lives in this closure and survived, but
  // the box element died with the old panel. Recreate it in the same state.
  function remount() {
    if (!visible && !running && !lines.length) return; // nothing to restore
    const box = ensureBox();
    if (box) box.hidden = !visible;
    setState(lastState); // the badge element died with the old panel DOM
  }

  // F2: tell the room. A participant whose speech may reach Google's
  // recognizer deserves to see that it's happening — consent belongs to the
  // room, not just the member who clicked Start.
  function broadcastStatus(on) {
    const t = window.SDZTransport;
    if (t && t.joined) {
      try {
        t.send({ kind: "tx-status", on: !!on });
      } catch {
        /* status is best-effort; never blocks the feature */
      }
    }
  }

  function onStartStop() {
    if (running) {
      running = false;
      stopRec();
      syncControls(ensureBox());
      broadcastStatus(false);
      speakerStop();
    } else {
      if (!SR) {
        setInterim("Speech recognition not available in this browser (Chrome required).");
        return;
      }
      running = true;
      networkErrorsInARow = 0;
      restarts = 0;
      retryDelay = RETRY_MIN_MS;
      shownReason = "";
      if (!startedAt) startedAt = new Date();
      startRec();
      syncControls(ensureBox());
      broadcastStatus(true);
      speakerStart();
    }
  }

  function startRec() {
    if (rec) stopRec();
    rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = lang;
    lastEventAt = Date.now();
    lastReason = "";
    sessionStartedAt = 0;

    rec.onstart = () => {
      lastEventAt = Date.now();
      sessionStartedAt = lastEventAt;
      setState("live");
    };
    rec.onaudiostart = () => {
      lastEventAt = Date.now();
    };

    rec.onresult = (ev) => {
      lastEventAt = Date.now();
      networkErrorsInARow = 0; // the service answered
      retryDelay = RETRY_MIN_MS; // it hears words, so quick restarts are fine again
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        const text = (r[0] && r[0].transcript ? r[0].transcript : "").trim();
        if (!text) continue;
        if (segStart === null) segStart = Date.now();
        if (r.isFinal) {
          addLine(text, segStart);
          segStart = null;
        }
        else interim += text + " ";
      }
      setInterim(interim.trim());
    };

    rec.onerror = (ev) => {
      lastEventAt = Date.now();
      lastReason = ev.error || "";
      // 'no-speech' / 'aborted' are routine — onend's auto-restart handles them.
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        running = false;
        setInterim("Microphone access denied — allow the mic for skool.com and press Start again.");
        syncControls(ensureBox());
        broadcastStatus(false); // the room saw ON; it must also see the stop
        speakerStop();
      } else if (ev.error === "network") {
        networkErrorsInARow += 1;
        if (networkErrorsInARow >= NETWORK_ERROR_LIMIT) {
          running = false;
          stopRec(); // clears the interim line, so the reason is set after it
          setInterim(giveUpMessage());
          syncControls(ensureBox());
          broadcastStatus(false); // the room saw ON; it must also see the stop
          speakerStop();
          return;
        }
        setInterim("Speech service unreachable (network) — retrying…");
        setState("retrying");
      }
    };

    // Chrome ends recognition on its own every so often (silence, service
    // limits). While the user wants it running, restart — that's what makes
    // "continuous" actually continuous.
    rec.onend = () => {
      const endedAt = Date.now();
      lastEventAt = endedAt;
      if (running) scheduleRestart(lastReason, sessionStartedAt ? endedAt - sessionStartedAt : 0);
    };

    try {
      rec.start();
    } catch (err) {
      // Live-test finding 2026-07-29: a failed start() used to be swallowed
      // with "next onend retries" — but a recognizer that never started never
      // fires onend, so the chain died silently while the UI said recording.
      // Schedule the retry ourselves; the watchdog is the backstop.
      scheduleRestart("start failed: " + ((err && err.name) || "unknown"), 0);
    }

    armWatchdog();
  }

  // One place decides how long to wait before the next session and what the
  // badge says meanwhile. `lived` = ms from onstart to onend (0 = it never
  // started). A young death doubles the wait (up to RETRY_MAX_MS); a session
  // that lived normally resets it.
  function scheduleRestart(reasonCode, lived) {
    restarts += 1;
    retryDelay = lived >= SHORT_SESSION_MS ? RETRY_MIN_MS : Math.min(retryDelay * 2, RETRY_MAX_MS);
    shownReason = describeReason(reasonCode);
    try {
      console.info(
        `[skool-dropzone] transcript session ended after ${lived} ms: ${shownReason}. ` +
          `Restart #${restarts}, next try in ${retryDelay} ms.`
      );
    } catch {
      /* logging is best-effort */
    }
    setState("retrying");
    setTimeout(() => {
      if (running) startRec();
    }, retryDelay);
  }

  // Backstop for every silent-death mode we can't enumerate: if the user wants
  // transcription and the recognizer has shown no sign of life for WATCHDOG_MS,
  // tear it down and start fresh. A needless restart during real silence is
  // harmless (there is no interim text to lose); a dead recognizer that LOOKS
  // alive is the failure that cost a meeting's transcript.
  function armWatchdog() {
    if (watchdog) return;
    watchdog = setInterval(() => {
      if (!running) return;
      if (Date.now() - lastEventAt > WATCHDOG_MS) {
        setState("retrying");
        startRec(); // stops the old instance first
      }
    }, 5000);
  }

  function disarmWatchdog() {
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
  }

  function stopRec() {
    if (!rec) return;
    rec.onend = null; // no auto-restart on a deliberate stop
    rec.onresult = null;
    rec.onerror = null;
    rec.onstart = null;
    rec.onaudiostart = null;
    try {
      rec.stop();
    } catch {
      /* already stopped */
    }
    rec = null;
    setInterim("");
    if (!running) {
      disarmWatchdog();
      setState("off");
    }
  }

  // Speaker stamping (U2 first slice): speaker.js samples Skool's yellow frame
  // while we run; each final line asks who held it during that utterance.
  function speakerStart() {
    const S = window.SDZSpeaker;
    if (!S) return;
    S.start();
    if (!nowTimer) nowTimer = setInterval(showNow, 500);
  }

  function speakerStop() {
    const S = window.SDZSpeaker;
    if (S) S.stop();
    if (nowTimer) clearInterval(nowTimer);
    nowTimer = null;
    showNow();
  }

  function showNow() {
    const box = ensureBox();
    const el = box && box.querySelector(".sdz-tx-now");
    if (!el) return;
    const S = window.SDZSpeaker;
    if (!running || !S) {
      el.hidden = true;
      return;
    }
    const names = S.current();
    el.hidden = false;
    const why = S.diagnose ? S.diagnose() : "";
    el.textContent = names.length
      ? `Speaking now (yellow frame): ${names.join(", ")}`
      : `Speaking now: no yellow frame found${why ? " (" + why + ")" : ""}`;
  }

  function addLine(text, began) {
    const t1 = Date.now();
    const S = window.SDZSpeaker;
    const who = S ? S.attribute(began || t1 - 3000, t1) : null;
    const line = { ts: t1, text, speaker: who ? who.label : "" };
    lines.push(line);
    const box = ensureBox();
    if (box) {
      renderLine(box, line);
      const dl = box.querySelector(".sdz-tx-download");
      if (dl) dl.disabled = false;
    }
  }

  function renderLine(box, line) {
    const list = box.querySelector(".sdz-tx-lines");
    if (!list) return;
    const div = document.createElement("div");
    div.className = "sdz-tx-line";
    const t = new Date(line.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const time = document.createElement("span");
    time.className = "sdz-tx-time";
    time.textContent = t;
    div.appendChild(time);
    if (line.speaker) {
      const who = document.createElement("span");
      who.className = "sdz-tx-who";
      if (line.speaker.charAt(0) === "(") who.classList.add("sdz-tx-unclear");
      who.textContent = line.speaker;
      div.appendChild(who);
    }
    const body = document.createElement("span");
    body.className = "sdz-tx-text";
    body.textContent = line.text;
    div.appendChild(body);
    list.appendChild(div);
    list.scrollTop = list.scrollHeight;
  }

  function setInterim(text) {
    const box = ensureBox();
    if (!box) return;
    const el = box.querySelector(".sdz-tx-interim");
    if (el) el.textContent = text;
  }

  // The badge tells the truth the Start button can't: whether the recognizer
  // is actually listening right now ("live"), between instances ("retrying"),
  // or off. `lastState` survives DOM re-mounts.
  let lastState = "off";
  function setState(state) {
    lastState = state;
    const box = ensureBox();
    if (!box) return;
    const el = box.querySelector(".sdz-tx-state");
    if (!el) return;
    if (state === "off") {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.dataset.state = state;
    const count = restarts ? ` · ${restarts} restart${restarts === 1 ? "" : "s"}` : "";
    el.textContent =
      state === "live"
        ? `● listening${count}`
        : `↻ restarting: ${shownReason || "starting again"}${count}`;
    el.title = shownReason ? `Last end: ${shownReason}` : "";
  }

  function syncControls(box) {
    if (!box) return;
    const btn = box.querySelector(".sdz-tx-start");
    if (btn) {
      btn.textContent = running ? "■ Stop" : "● Start";
      btn.classList.toggle("sdz-tx-live", running);
    }
    // Operator 2026-12-07: the notice only makes sense while a transcript runs.
    const tell = box.querySelector(".sdz-tx-tell");
    if (tell) {
      tell.disabled = !running;
      tell.hidden = !showTell;
    }
    const tellShow = box.querySelector(".sdz-tx-tell-show");
    if (tellShow) tellShow.checked = showTell;
  }

  // Clipboard only. If the browser blocks it, the sentence is shown so it can
  // be copied by hand: the user is never left with nothing to paste.
  function copyNotice() {
    if (!running || !showTell) return;
    const box = ensureBox();
    const btn = box && box.querySelector(".sdz-tx-tell");
    const confirm = (label) => {
      if (!btn) return;
      btn.textContent = label;
      setTimeout(() => { btn.textContent = "📋 Tell the room"; }, 4000);
    };
    const done = () => confirm("✓ Copied: paste it into Skool's chat");
    const fallback = () => {
      let ok = false;
      try {
        const ta = document.createElement("textarea");
        ta.value = CALL_NOTICE;
        ta.style.cssText = "position:fixed;left:-9999px;top:0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch (e) {
        ok = false;
      }
      if (ok) done();
      else setInterim("Clipboard blocked by the browser. Copy this into Skool's chat: " + CALL_NOTICE);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(CALL_NOTICE).then(done, fallback);
    } else {
      fallback();
    }
  }

  // Preference storage, same order as layout.js: sync, then local, then none.
  // Without storage the default (shown) applies and nothing breaks.
  function prefArea() {
    try {
      if (typeof chrome !== "undefined" && chrome.storage) return chrome.storage.sync || chrome.storage.local || null;
    } catch (e) {
      /* extension context gone (extension reloaded under the page) */
    }
    return null;
  }

  function saveTellPref() {
    const area = prefArea();
    if (!area) return;
    try {
      area.set({ [TELL_PREF_KEY]: showTell });
    } catch (e) {
      /* not remembered this time; the panel on screen is still right */
    }
  }

  function loadTellPref() {
    const area = prefArea();
    if (!area) return;
    try {
      area.get(TELL_PREF_KEY, (stored) => {
        if (stored && typeof stored[TELL_PREF_KEY] === "boolean") {
          showTell = stored[TELL_PREF_KEY];
          const p = panel();
          const box = p && p.querySelector(`.${BOX_CLASS}`);
          if (box) syncControls(box);
        }
      });
    } catch (e) {
      /* default (shown) stays */
    }
  }
  loadTellPref();

  function download() {
    if (!lines.length) return;
    const stamp = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ` +
      d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    // The file travels without the panel, so its limits have to travel in it
    // (stakeholder review 2026-11-28: a later reader could not tell).
    const limits =
      "How this was made: recorded from one participant's microphone. Speech that microphone did not pick up is missing.\n" +
      "The audio was sent to Google's speech service to be turned into text.\n" +
      'Names come from Skool\'s speaker highlight and are approximate, especially where speakers change. "(speaker unclear)" marks lines where it could not tell.\n';
    const header = `skool-dropzone transcript — started ${stamp(startedAt || new Date())} — ${lines.length} lines\n${limits}\n`;
    const body = lines
      .map((l) => `[${new Date(l.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}] ${l.speaker ? l.speaker + ": " : ""}${l.text}`)
      .join("\n");
    const blob = new Blob([header + body], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const d = startedAt || new Date();
    a.download = `skool-transcript-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  window.SDZTranscribe = {
    toggle,
    remount,
    callNotice: CALL_NOTICE,
    get lines() {
      return lines.slice(); // for the meeting archive
    },
  };
})();
