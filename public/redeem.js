// Buyer page logic, shared by the PDF page (/) and the account store (/acc).
// <body data-site="notes"> or <body data-site="acc"> says which page this is.
(() => {
  const $ = (id) => document.getElementById(id);
  const site = document.body.dataset.site === "acc" ? "acc" : "notes";
  const buttonText = $("submitBtn").textContent;
  let widgetId = null;

  async function init() {
    // Link from the Shopee chat message: ?order=ORDER_ID fills in the box
    const fromLink = new URLSearchParams(location.search).get("order");
    if (fromLink) $("orderId").value = fromLink.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 25);

    const cfg = await fetch("/api/config").then((r) => r.json());
    if (site === "notes") {
      $("shopName").textContent = cfg.shopName;
      document.title = "Redeem — " + cfg.shopName;
    } else if (cfg.accName) {
      $("accName").textContent = cfg.accName;
      document.title = cfg.accName;
    }
    const render = () => {
      widgetId = turnstile.render("#turnstile", { sitekey: cfg.siteKey, theme: "auto" });
    };
    if (window.turnstile) render();
    else window.addEventListener("load", () => window.turnstile && render());
  }

  // redirectUrl = the other store's page for this order ("Please redeem at <link>")
  function showError(message, redirectUrl) {
    const el = $("error");
    el.textContent = "";
    if (redirectUrl) {
      const a = document.createElement("a");
      a.href = redirectUrl;
      a.textContent = new URL(redirectUrl).origin;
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
    const token = window.turnstile && widgetId !== null ? turnstile.getResponse(widgetId) : "";
    if (!token) return showError("Please complete the security check first.");

    $("submitBtn").disabled = true;
    $("submitBtn").textContent = "Checking order…";
    try {
      const res = await fetch("/api/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId, turnstileToken: token, site }),
      });
      const data = await res.json();
      if (!res.ok) return showError(data.error || "Something went wrong.", data.redirectUrl);
      showSuccess(data);
    } catch (err) {
      showError("Something went wrong. Please try again.");
    } finally {
      $("submitBtn").disabled = false;
      $("submitBtn").textContent = buttonText;
      if (window.turnstile && widgetId !== null) turnstile.reset(widgetId);
    }
  });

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

  function credRow(label, value) {
    const row = document.createElement("div");
    row.className = "cred";
    const k = document.createElement("span");
    k.className = "k";
    k.textContent = label;
    const v = document.createElement("code");
    v.textContent = value;
    row.append(k, v, copyButton(value));
    return row;
  }

  // Outlook / Hotmail account: Microsoft sends its security code to the shop's Gmail; the buyer fetches it here.
  // Only codes for THIS account, from the last few minutes, ever show.
  const POLL_MS = 5000, POLL_FOR_MS = 3 * 60 * 1000;
  function microsoftCodeBox(email, token, recoveryEmail) {
    const wrap = document.createElement("div");
    wrap.className = "ms-code";
    const how = document.createElement("ol");
    how.className = "ms-steps";
    const step = (...parts) => { const li = document.createElement("li"); li.append(...parts); how.appendChild(li); };
    step("When Microsoft asks to verify, choose ", b("Email"), ".");
    if (recoveryEmail) {
      step("Type this email exactly, then press ", b("Send code"), ":");
      how.lastChild.appendChild(credRow("Email", recoveryEmail));
    } else {
      step("Press ", b("Send code"), ".");
    }
    step("Press the button below. The code appears here within about 1 minute.");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Get verification code";
    const result = document.createElement("div");
    result.className = "ms-result";
    wrap.append(how, btn, result);

    let timer = null, startedAt = 0;
    const stop = () => { clearTimeout(timer); timer = null; btn.disabled = false; btn.textContent = "Get verification code"; };
    const say = (text, cls) => { result.className = "ms-result" + (cls ? " msg " + cls : ""); result.textContent = text; };
    async function check() {
      try {
        const res = await fetch("/api/mailcodes/get", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token, email }),
        });
        const data = await res.json();
        if (!res.ok) { stop(); return say(data.error || "Something went wrong.", "err"); }
        if (data.codes && data.codes.length) {
          stop();
          const c = data.codes[0];
          result.className = "ms-result";
          result.textContent = "";
          result.appendChild(credRow("Code", c.code));
          const note = document.createElement("div");
          note.className = "hint";
          note.textContent = `Received ${c.ageSec < 60 ? "just now" : Math.floor(c.ageSec / 60) + " min ago"}. ` +
            (data.shared ? "If this code doesn't work, ask Microsoft for a new one and press the button again." :
              "Need another? Ask Microsoft for a new code, then press the button again.");
          result.appendChild(note);
          return;
        }
        if (Date.now() - startedAt > POLL_FOR_MS) {
          stop();
          return say(`No code yet. Check that you typed ${recoveryEmail || "the email"} correctly and pressed Send code, then press the button again.`, "err");
        }
        say("⏳ Waiting for the code from Microsoft…");
        timer = setTimeout(check, POLL_MS);
      } catch (e) {
        if (Date.now() - startedAt > POLL_FOR_MS) { stop(); return say("Connection problem. Please press the button again.", "err"); }
        timer = setTimeout(check, POLL_MS);
      }
    }
    btn.onclick = () => {
      if (timer) return;
      startedAt = Date.now();
      btn.disabled = true;
      btn.textContent = "Checking…";
      say("⏳ Waiting for the code from Microsoft…");
      check();
    };
    return wrap;
  }
  function b(text) { const el = document.createElement("b"); el.textContent = text; return el; }

  function showSuccess(data) {
    $("okOrder").textContent = data.orderId;
    $("successLead").textContent = data.product ? "For: " + data.product : "";

    $("fileList").innerHTML = "";
    for (const n of data.notes || []) {
      const a = document.createElement("a");
      a.className = "file";
      a.href = n.url;
      a.innerHTML = '<span class="icon">📄</span><span><div class="name"></div><div class="sub"></div></span><span class="go">Download</span>';
      a.querySelector(".name").textContent = n.title;
      a.querySelector(".sub").textContent = n.fileName;
      $("fileList").appendChild(a);
    }
    // The order also has an OTP item: it is collected on the OTP page
    if (data.otpUrl) {
      const a = document.createElement("a");
      a.className = "file";
      a.href = data.otpUrl;
      a.innerHTML = '<span class="icon">📱</span><span><div class="name">OTP number</div><div class="sub">Your order also includes an OTP number</div></span><span class="go">Open</span>';
      $("fileList").appendChild(a);
    }

    $("accountList").innerHTML = "";
    (data.accounts || []).forEach((acc, i) => {
      const box = document.createElement("div");
      box.className = "account";
      const title = document.createElement("div");
      title.className = "title";
      title.textContent = data.accounts.length > 1 ? `Account ${i + 1}` : "Your account";
      box.append(title, credRow("Email/Account", acc.email), credRow("Password", acc.password));
      if (acc.microsoft && data.codeToken) box.appendChild(microsoftCodeBox(acc.email, data.codeToken, data.recoveryEmail));
      $("accountList").appendChild(box);
    });
    $("accountNote").classList.toggle("hidden", !(data.accounts || []).length);

    $("stockMsg").textContent = data.outOfStockMessage || "";
    $("stockMsg").classList.toggle("hidden", !data.outOfStock);

    const hasNotes = (data.notes || []).length > 0;
    $("expiryNote").textContent = hasNotes
      ? `Download links work for ${data.expiresInHours} hours. Save the files to your device. ` +
        `You can redeem this order ${data.redeemsLeft} more time(s) if you lose them.`
      : `You can open this order again ${data.redeemsLeft} more time(s) to see the same details.`;
    $("redeemView").classList.add("hidden");
    $("successView").classList.remove("hidden");
  }

  $("againBtn").addEventListener("click", () => {
    $("orderId").value = "";
    $("successView").classList.add("hidden");
    $("redeemView").classList.remove("hidden");
  });

  init().catch(() => showError("Could not load the page. Please refresh."));
})();
