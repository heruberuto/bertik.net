// ==UserScript==
// @name         Otto Keyboard Control
// @namespace    https://bertik.net/
// @version      1.0.2
// @description  Drive HP Otto robots from app.hprobots.com with the keyboard (WASD / arrows, space to stop). The remote is a Flutter canvas with no real buttons, so you calibrate once by clicking each control; keys then press-and-hold those spots.
// @author       Herbert Ullrich
// @homepageURL  https://bertik.net/otto
// @match        https://app.hprobots.com/*
// @run-at       document-idle
// @grant        none
// @downloadURL  https://bertik.net/otto-keys.user.js
// @updateURL    https://bertik.net/otto-keys.user.js
// ==/UserScript==

/*
 * Why this exists
 * ---------------
 * The HP Otto remote (app.hprobots.com/control) is a Flutter app rendered with
 * CanvasKit: the D-pad "buttons" are pixels painted on a <canvas>, not DOM
 * elements. There is nothing to querySelector and nothing to attach a handler
 * to. So instead of targeting elements, we:
 *
 *   1. Ask you (once) to click each control. We store the click position as a
 *      fraction of the Flutter view, in localStorage.
 *   2. On keydown we synthesize a real PointerEvent "press" at that spot; on
 *      keyup we synthesize the matching "release". To Flutter this is
 *      indistinguishable from a finger, so whatever the button does, it does.
 *
 * Keys use e.code (physical position), so W is the physical W key on both
 * QWERTY and Czech QWERTZ keyboards.
 */

(function () {
  "use strict";

  // ---- config ------------------------------------------------------------
  const STORE_COORDS = "ottoKeys.coords.v1";
  const STORE_PREFS = "ottoKeys.prefs.v1";
  const TAP_MS = 90; // press->release delay for tap actions & repeat-mode taps
  const REPEAT_MS = 140; // interval between taps when "repeat while held" is on

  // Physical-key -> action. e.code is layout independent.
  const ACTIONS = [
    { id: "forward", label: "Forward", keys: ["KeyW", "ArrowUp"], mode: "hold" },
    { id: "back", label: "Back", keys: ["KeyS", "ArrowDown"], mode: "hold" },
    { id: "left", label: "Left", keys: ["KeyA", "ArrowLeft"], mode: "hold" },
    { id: "right", label: "Right", keys: ["KeyD", "ArrowRight"], mode: "hold" },
    { id: "stop", label: "Stop", keys: ["Space"], mode: "tap" },
  ];
  const KEY_TO_ACTION = {};
  for (const a of ACTIONS) for (const k of a.keys) KEY_TO_ACTION[k] = a;

  // ---- state -------------------------------------------------------------
  let coords = loadJSON(STORE_COORDS, {}); // { actionId: {fx, fy} }
  const prefs = Object.assign(
    { enabled: true, repeat: false },
    loadJSON(STORE_PREFS, {})
  );
  const active = new Map(); // actionId -> { pointerId, x, y, timer } (≤1 direction live)
  const dirStack = []; // held direction ids in press order; last = currently driven
  let pointerSeq = 10;
  let calibrating = false;
  const rows = {}; // actionId -> HUD row element (for highlighting)

  // ---- helpers -----------------------------------------------------------
  function loadJSON(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key)) || fallback;
    } catch {
      return fallback;
    }
  }
  function saveJSON(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {
      /* ignore quota / privacy mode */
    }
  }

  function getView() {
    return document.querySelector("flutter-view") || document.querySelector("flt-glass-pane") || document.body;
  }

  // Turn a stored fraction into current client pixel coordinates.
  function coordFor(id) {
    const c = coords[id];
    if (!c) return null;
    const r = getView().getBoundingClientRect();
    return { x: r.left + c.fx * r.width, y: r.top + c.fy * r.height };
  }

  function firePointer(type, x, y, pointerId, isDown, isPrimary) {
    const target = document.elementFromPoint(x, y) || getView();
    if (!target) return;
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        pointerId,
        pointerType: "mouse",
        isPrimary,
        clientX: x,
        clientY: y,
        screenX: x,
        screenY: y,
        button: 0,
        buttons: isDown ? 1 : 0,
        pressure: isDown ? 0.5 : 0,
        width: 1,
        height: 1,
      })
    );
  }

  // one full press/release at a spot (used for taps)
  function tapAt(x, y) {
    const id = pointerSeq++;
    const primary = active.size === 0;
    firePointer("pointerdown", x, y, id, true, primary);
    setTimeout(() => firePointer("pointerup", x, y, id, false, primary), TAP_MS);
  }

  function startAction(a) {
    const p = coordFor(a.id);
    if (!p) {
      toast(`"${a.label}" isn't calibrated yet — click Calibrate.`);
      return;
    }

    if (a.mode === "tap") {
      // Stop is momentary: drop every held direction (and its pointer), then tap.
      releaseAll();
      highlight(a.id, true);
      tapAt(p.x, p.y);
      setTimeout(() => highlight(a.id, false), TAP_MS + 40);
      return;
    }

    // Directions are last-press-wins: only ONE is ever sent to the remote at a
    // time. Two simultaneous pointers made Flutter cancel and stop, so we keep a
    // stack of held keys, drive the top one, and resume the previous key when
    // the top is released.
    if (dirStack.includes(a.id)) return; // already held (ignore auto-repeat)
    const currentTop = dirStack[dirStack.length - 1];
    if (currentTop) deactivate(byId(currentTop)); // suspend previous direction
    dirStack.push(a.id);
    activate(a, p);
  }

  // Begin sending a direction — a single live pointer (or repeated taps).
  function activate(a, p) {
    p = p || coordFor(a.id);
    if (!p) return;
    if (prefs.repeat) {
      const rec = { x: p.x, y: p.y, timer: null };
      active.set(a.id, rec);
      tapAt(p.x, p.y);
      rec.timer = setInterval(() => tapAt(p.x, p.y), REPEAT_MS);
    } else {
      const id = pointerSeq++;
      active.set(a.id, { pointerId: id, x: p.x, y: p.y });
      firePointer("pointerdown", p.x, p.y, id, true, true);
    }
    highlight(a.id, true);
  }

  // Stop sending a direction, releasing its live pointer if there is one.
  function deactivate(a) {
    const rec = active.get(a.id);
    if (rec) {
      if (rec.timer) clearInterval(rec.timer);
      else firePointer("pointerup", rec.x, rec.y, rec.pointerId, false, true);
      active.delete(a.id);
    }
    highlight(a.id, false);
  }

  function stopAction(a) {
    if (!a) return;
    const wasTop = dirStack[dirStack.length - 1] === a.id;
    const idx = dirStack.indexOf(a.id);
    if (idx !== -1) dirStack.splice(idx, 1);
    deactivate(a);
    // If the currently-driven direction was released, resume the one beneath it.
    if (wasTop) {
      const newTop = dirStack[dirStack.length - 1];
      if (newTop) activate(byId(newTop));
    }
  }

  function byId(id) {
    return ACTIONS.find(a => a.id === id);
  }

  function releaseAll() {
    for (const id of [...active.keys()]) deactivate(byId(id));
    dirStack.length = 0;
  }

  function isEditable(el) {
    if (!el) return false;
    const t = el.tagName;
    return t === "INPUT" || t === "TEXTAREA" || el.isContentEditable;
  }

  // ---- keyboard ----------------------------------------------------------
  window.addEventListener(
    "keydown",
    e => {
      if (!prefs.enabled || calibrating) return;
      if (isEditable(document.activeElement)) return; // don't hijack the code editor / text fields
      const a = KEY_TO_ACTION[e.code];
      if (!a) return;
      e.preventDefault(); // stop space/arrows from scrolling the page
      if (e.repeat) return; // one press per physical keydown
      startAction(a);
    },
    true
  );

  window.addEventListener(
    "keyup",
    e => {
      if (!prefs.enabled) return;
      const a = KEY_TO_ACTION[e.code];
      if (!a || a.mode !== "hold") return;
      stopAction(a);
    },
    true
  );

  // Safety: never let the robot run away if the tab loses focus.
  window.addEventListener("blur", releaseAll);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) releaseAll();
  });

  // ---- calibration -------------------------------------------------------
  function startCalibration() {
    if (calibrating) return;
    releaseAll();
    calibrating = true;
    const queue = ACTIONS.slice();
    // Collect clicks into a draft, then commit it to the module-level `coords`
    // (and localStorage). Do NOT name anything here `coords` — a local of that
    // name would shadow the module variable, and calibration would write to a
    // throwaway object that coordFor()/renderStatus() never read.
    const draft = Object.assign({}, coords);
    const step = () => {
      const a = queue.shift();
      if (!a) {
        calibrating = false;
        coords = draft; // commit so driving + status update immediately
        saveJSON(STORE_COORDS, coords); // persist across reloads
        setPrompt("");
        toast("Calibration saved ✓");
        renderStatus();
        return;
      }
      setPrompt(`Click the “${a.label}” button on the remote…  (Esc to cancel)`);
      const onClick = ev => {
        if (hud.contains(ev.target)) return; // ignore clicks on our own panel
        const r = getView().getBoundingClientRect();
        draft[a.id] = {
          fx: (ev.clientX - r.left) / r.width,
          fy: (ev.clientY - r.top) / r.height,
        };
        cleanup();
        step();
      };
      const onKey = ev => {
        if (ev.key === "Escape") {
          cleanup();
          calibrating = false;
          setPrompt("");
          toast("Calibration cancelled");
        }
      };
      const cleanup = () => {
        window.removeEventListener("click", onClick, true);
        window.removeEventListener("keydown", onKey, true);
      };
      // defer so the click that opened calibration isn't captured as input
      setTimeout(() => {
        window.addEventListener("click", onClick, true);
        window.addEventListener("keydown", onKey, true);
      }, 0);
    };
    step();
  }

  // ---- HUD ---------------------------------------------------------------
  const CSS = `
  .ottok-hud{position:fixed;left:12px;bottom:12px;z-index:2147483647;
    font:12px/1.4 system-ui,sans-serif;color:#e8e8e8;pointer-events:none;
    max-width:230px;-webkit-user-select:none;user-select:none}
  .ottok-panel{background:rgba(18,18,20,.9);border:1px solid #333;border-radius:10px;
    padding:8px 10px;backdrop-filter:blur(4px);box-shadow:0 4px 16px rgba(0,0,0,.4)}
  .ottok-head{display:flex;align-items:center;justify-content:space-between;gap:8px;
    pointer-events:auto;cursor:default}
  .ottok-title{font-weight:600;letter-spacing:.2px}
  .ottok-body{margin-top:6px}
  .ottok-rows{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;margin:4px 0 8px}
  .ottok-key{font-family:ui-monospace,monospace;color:#9ad}
  .ottok-row.on .ottok-key,.ottok-row.on .ottok-lbl{color:#7CFC98;font-weight:600}
  .ottok-btns{display:flex;flex-wrap:wrap;gap:6px;pointer-events:auto}
  .ottok-btn{pointer-events:auto;cursor:pointer;background:#2a2a30;border:1px solid #444;
    color:#eee;border-radius:6px;padding:3px 8px;font:11px system-ui}
  .ottok-btn:hover{background:#35353d}
  .ottok-chk{display:flex;align-items:center;gap:5px;pointer-events:auto;cursor:pointer;margin-top:6px;color:#bbb}
  .ottok-status{margin-top:6px;color:#f4b942}
  .ottok-status.ok{color:#7CFC98}
  .ottok-toast{position:fixed;left:12px;bottom:12px;z-index:2147483647;background:#111;
    border:1px solid #444;border-radius:8px;padding:8px 12px;color:#fff;font:12px system-ui;
    max-width:260px;pointer-events:none;transition:opacity .3s;opacity:0}
  .ottok-min .ottok-body{display:none}
  `;
  const styleEl = document.createElement("style");
  styleEl.textContent = CSS;
  document.documentElement.appendChild(styleEl);

  const hud = document.createElement("div");
  hud.className = "ottok-hud" + (prefs.enabled ? "" : " ottok-min");
  hud.innerHTML = `
    <div class="ottok-panel">
      <div class="ottok-head">
        <span class="ottok-title">⌨️ Otto Keys</span>
        <button class="ottok-btn" data-act="min">–</button>
      </div>
      <div class="ottok-body">
        <div class="ottok-rows"></div>
        <div class="ottok-btns">
          <button class="ottok-btn" data-act="cal">Calibrate</button>
          <button class="ottok-btn" data-act="toggle"></button>
        </div>
        <label class="ottok-chk"><input type="checkbox" data-act="repeat"> repeat while held</label>
        <div class="ottok-status"></div>
      </div>
    </div>`;
  document.body.appendChild(hud);

  const rowsEl = hud.querySelector(".ottok-rows");
  for (const a of ACTIONS) {
    const keyLabel = a.keys
      .map(k => k.replace("Key", "").replace("Arrow", "").replace("Space", "Space") || k)
      .map(k => (k === "Up" ? "↑" : k === "Down" ? "↓" : k === "Left" ? "←" : k === "Right" ? "→" : k))
      .join(" / ");
    const row = document.createElement("div");
    row.className = "ottok-row";
    row.style.display = "contents";
    row.innerHTML = `<span class="ottok-key">${keyLabel}</span><span class="ottok-lbl">${a.label}</span>`;
    // give the two cells a shared parent flag for highlighting
    row.dataset.id = a.id;
    rowsEl.appendChild(row.querySelector(".ottok-key"));
    rowsEl.appendChild(row.querySelector(".ottok-lbl"));
    rows[a.id] = { key: rowsEl.lastElementChild.previousElementSibling, lbl: rowsEl.lastElementChild };
  }

  function highlight(id, on) {
    const r = rows[id];
    if (!r) return;
    r.key.classList.toggle("ottok-on", on);
    // toggle a wrapper class via both cells
    r.key.style.color = on ? "#7CFC98" : "";
    r.lbl.style.color = on ? "#7CFC98" : "";
    r.key.style.fontWeight = on ? "600" : "";
    r.lbl.style.fontWeight = on ? "600" : "";
  }

  const toggleBtn = hud.querySelector('[data-act="toggle"]');
  const repeatChk = hud.querySelector('[data-act="repeat"]');
  const statusEl = hud.querySelector(".ottok-status");
  repeatChk.checked = prefs.repeat;

  hud.addEventListener("click", e => {
    const act = e.target && e.target.dataset && e.target.dataset.act;
    if (act === "cal") startCalibration();
    else if (act === "toggle") {
      prefs.enabled = !prefs.enabled;
      if (!prefs.enabled) releaseAll();
      saveJSON(STORE_PREFS, prefs);
      renderStatus();
    } else if (act === "min") {
      hud.classList.toggle("ottok-min");
    }
  });
  repeatChk.addEventListener("change", () => {
    prefs.repeat = repeatChk.checked;
    releaseAll();
    saveJSON(STORE_PREFS, prefs);
  });

  function renderStatus() {
    toggleBtn.textContent = prefs.enabled ? "Disable" : "Enable";
    const missing = ACTIONS.filter(a => !coords[a.id]);
    if (!prefs.enabled) {
      statusEl.className = "ottok-status";
      statusEl.textContent = "Disabled — keys ignored.";
    } else if (missing.length) {
      statusEl.className = "ottok-status";
      statusEl.textContent = "Not calibrated — click Calibrate.";
    } else {
      statusEl.className = "ottok-status ok";
      statusEl.textContent = "Ready — drive with the keys.";
    }
  }
  renderStatus();

  // ---- toast + prompt ----------------------------------------------------
  let toastEl, toastTimer;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "ottok-toast";
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.opacity = "1";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.style.opacity = "0"), 2600);
  }
  function setPrompt(msg) {
    if (msg) toast(msg);
    else if (toastEl) toastEl.style.opacity = "0";
  }

  // eslint-disable-next-line no-console
  console.log("[Otto Keys] loaded. Calibrate once, then drive with WASD / arrows, space = stop.");
})();
