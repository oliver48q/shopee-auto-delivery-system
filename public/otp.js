// OTP page logic (/otp): Order ID + security check, then one box per number the order includes.
// The server gives a page token after the check, so refreshing the codes doesn't need a new check.
(() => {
  const $ = (id) => document.getElementById(id);
  const POLL_MS = 5000;
  let widgetId = null;
  let token = "";
  let units = [];
  let maxTries = 3;
  let deadlines = {};  // unit -> { expires, cancel } (ms on this device)
  let pollTimer = null;
  let busy = false;
  let lastLook = "";

  // The token survives a refresh of this tab (so refreshing doesn't use up a redeem)
  const saveToken = (orderId, t) => { try { sessionStorage.setItem("otpToken", JSON.stringify({ orderId, token: t })); } catch (e) {} };
  const savedToken = () => { try { return JSON.parse(sessionStorage.getItem("otpToken") || "null"); } catch (e) { return null; } };
  const clearToken = () => { try { sessionStorage.removeItem("otpToken"); } catch (e) {} };

  async function init() {
    // Link from the Shopee chat message: ?order=ORDER_ID fills in the box
    const fromLink = new URLSearchParams(location.search).get("order");
    const orderId = fromLink ? fromLink.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 25) : "";
    if (orderId) $("orderId").value = orderId;

    // Still valid from earlier in this tab: straight to the numbers
    const saved = savedToken();
    if (saved && (!orderId || saved.orderId === orderId)) {
      token = saved.token;
      await post("state");
    }

    // The security check is still needed if the token has expired or for another order
    const cfg = await fetch("/api/config").then((r) => r.json());
    const render = () => {
      widgetId = turnstile.render("#turnstile", { sitekey: cfg.siteKey, theme: "auto" });
    };
    if (window.turnstile) render();
    else window.addEventListener("load", () => window.turnstile && render());
  }

  // redirectUrl = the right page for this order ("Please redeem at <link>")
  function showError(message, redirectUrl) {
    const el = $("error");
    el.textContent = "";
    if (redirectUrl) {
      const a = document.createElement("a");
      a.href = redirectUrl;
      a.textContent = new URL(redirectUrl).origin + new URL(redirectUrl).pathname.replace(/\/$/, "");
      el.append("Please redeem at ", a);
    } else {
      el.textContent = message;
    }
    el.classList.remove("hidden");
  }

  $("redeemForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("error").classList.add("hidden");
    const orderId = $("orderId").value.trim();
    const turnstileToken = window.turnstile && widgetId !== null ? turnstile.getResponse(widgetId) : "";
    if (!turnstileToken) return showError("Please complete the security check first.");

    $("submitBtn").disabled = true;
    $("submitBtn").textContent = "Checking order…";
    try {
      const res = await fetch("/api/otp/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId, turnstileToken }),
      });
      const data = await res.json();
      if (!res.ok) return showError(data.error || "Something went wrong.", data.redirectUrl);
      show(data);
    } catch (err) {
      showError("Something went wrong. Please try again.");
    } finally {
      $("submitBtn").disabled = false;
      $("submitBtn").textContent = "Continue";
      if (window.turnstile && widgetId !== null) turnstile.reset(widgetId);
    }
  });

  // state / number / cancel / again. Returns true if the page could be shown.
  // A background refresh is skipped while another request runs; a button press waits for it instead of being lost.
  let inflight = Promise.resolve();
  async function post(route, extra = {}) {
    if (route === "state" && busy) return false;
    while (busy) await inflight;
    busy = true;
    let done;
    inflight = new Promise((r) => (done = r));
    try {
      const res = await fetch("/api/otp/" + route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, ...extra }),
      });
      const data = await res.json();
      if (data.expired || res.status === 401) {
        clearToken();
        token = "";
        stopPolling();
        $("numbersView").classList.add("hidden");
        $("redeemView").classList.remove("hidden");
        if (route !== "state" || data.blocked) showError(data.error);
        return false;
      }
      if (!res.ok) {
        setActionError(data.error || "Something went wrong.");
        return false;
      }
      show(data);
      setActionError(data.error || "");
      return true;
    } catch (err) {
      setActionError("Connection problem. Retrying…");
      return false;
    } finally {
      busy = false;
      done();
    }
  }

  function setActionError(text) {
    $("actionError").textContent = text;
    $("actionError").classList.toggle("hidden", !text);
  }

  function show(data) {
    token = data.token || token;
    saveToken(data.orderId, token);
    units = data.units || [];
    maxTries = data.maxTries || maxTries;
    const now = Date.now();
    deadlines = {};
    for (const u of units) {
      if (u.expiresInSec !== undefined) deadlines[u.unit] = { expires: now + u.expiresInSec * 1000, cancel: now + u.cancelInSec * 1000 };
    }
    $("okOrder").textContent = data.orderId;
    $("productLead").textContent = data.product ? "For: " + data.product : "";
    $("redeemView").classList.add("hidden");
    $("numbersView").classList.remove("hidden");
    // Redraw only when something changed (not on every refresh): a redraw would swallow a tap on a button
    const look = JSON.stringify(units.map(({ expiresInSec, cancelInSec, ...rest }) => ({ ...rest, ended: expiresInSec === 0 })));
    if (look !== lastLook || !$("unitList").children.length) {
      lastLook = look;
      render();
    } else {
      tick();
    }
    // Keep asking for the code while a number is waiting
    if (units.some((u) => u.status === "waiting" || u.status === "renting" || u.waitingAgain)) startPolling();
    else stopPolling();
  }

  function startPolling() {
    if (!pollTimer) pollTimer = setInterval(() => post("state"), POLL_MS);
  }
  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function copyButton(value) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ghost";
    btn.textContent = "Copy";
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(value);
      } catch (e) {
        // Older browsers: copy through a hidden text box
        const t = document.createElement("textarea");
        t.value = value;
        document.body.appendChild(t);
        t.select();
        document.execCommand("copy");
        t.remove();
      }
      btn.textContent = "Copied ✓";
      setTimeout(() => (btn.textContent = "Copy"), 1500);
    };
    return btn;
  }

  function credRow(label, value, cls) {
    const row = document.createElement("div");
    row.className = "cred";
    const k = document.createElement("span");
    k.className = "k";
    k.textContent = label;
    const v = document.createElement("code");
    if (cls) v.className = cls;
    v.textContent = value;
    row.append(k, v, copyButton(value));
    return row;
  }

  // workingText = shown on the button while its request runs
  function actionButton(label, ghost, onclick, workingText = "Please wait…") {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "act" + (ghost ? " ghost" : "");
    b.textContent = label;
    b.onclick = async () => {
      if (b.dataset.working) return;
      b.dataset.working = "1";
      b.disabled = true;
      b.textContent = workingText;
      lastLook = ""; // always redraw with the answer
      try {
        await onclick();
      } finally {
        // Still on the page (no redraw happened, e.g. an error): make it usable again
        delete b.dataset.working;
        b.disabled = false;
        b.textContent = label;
        tick();
      }
    };
    return b;
  }

  const mmss = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  const secondsLeft = (ms) => Math.max(Math.round((ms - Date.now()) / 1000), 0);

  function render() {
    const list = $("unitList");
    list.innerHTML = "";
    units.forEach((u, i) => {
      const box = document.createElement("div");
      box.className = "account";
      box.dataset.unit = u.unit;
      const title = document.createElement("div");
      title.className = "title";
      title.textContent = u.name + (units.length > 1 ? ` — number ${i + 1}` : "");
      box.appendChild(title);
      const state = document.createElement("div");
      state.className = "state";

      if (u.status === "new") {
        if (u.triesLeft < maxTries) state.textContent = `${u.triesLeft} number(s) left to try.`;
        box.append(state, actionButton("Get number", false, () => post("number", { unit: u.unit }), "Getting a number…"));
      } else if (u.status === "renting") {
        state.textContent = "Getting a number…";
        box.appendChild(state);
      } else if (u.status === "waiting") {
        state.dataset.live = "Waiting for the SMS";
        box.append(credRow("Number", u.phone), state);
        const cancel = actionButton("No code? Cancel and get a new number", true, () => post("cancel", { unit: u.unit }), "Cancelling this number…");
        cancel.dataset.cancel = "1";
        box.appendChild(cancel);
      } else if (u.status === "received") {
        // Once a code arrived the number stays: only another code on the SAME number, never a new number
        box.append(credRow("Number", u.phone), credRow("Code", u.code, "otp"));
        if (u.waitingAgain) {
          state.dataset.live = "Waiting for a new code";
          const note = document.createElement("div");
          note.className = "hint";
          note.textContent = "Now press \"resend code\" in the app. The new code replaces the one above.";
          box.append(state, note);
        } else {
          const ok = document.createElement("div");
          ok.className = "msg ok";
          ok.textContent = "Code received ✓";
          box.appendChild(ok);
          if (u.canAskAgain) {
            box.appendChild(actionButton("Get a new code (same number)", true, () => post("again", { unit: u.unit }), "Asking for a new code…"));
          } else {
            const ended = document.createElement("div");
            ended.className = "hint";
            ended.textContent = "This number has ended and can't receive more codes.";
            box.appendChild(ended);
          }
        }
      } else {
        const err = document.createElement("div");
        err.className = "msg err";
        err.textContent = "No code arrived on any number for this item. Please message us on Shopee chat with your Order ID.";
        box.appendChild(err);
      }
      list.appendChild(box);
    });
    tick();
  }

  // Count down every second without asking the server
  function tick() {
    for (const box of document.querySelectorAll("#unitList .account")) {
      const d = deadlines[box.dataset.unit];
      const live = box.querySelector("[data-live]");
      if (!d || !live) continue;
      const left = secondsLeft(d.expires);
      live.textContent = left > 0 ? `⏳ ${live.dataset.live}… ${mmss(left)} left` : "⏳ Checking…";
      const cancel = box.querySelector("[data-cancel]");
      const wait = secondsLeft(d.cancel);
      if (cancel && !cancel.dataset.working) {
        cancel.disabled = wait > 0;
        cancel.textContent = wait > 0 ? `No code? You can get a new number in ${mmss(wait)}` : "No code? Cancel and get a new number";
      }
    }
  }
  setInterval(tick, 1000);

  $("againBtn").addEventListener("click", () => {
    clearToken();
    token = "";
    stopPolling();
    location.href = location.pathname;
  });

  init().catch(() => showError("Could not load the page. Please refresh."));
})();
