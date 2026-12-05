// Notes redemption website — backend (runs on Cloudflare Workers)
//
// Buyer flow:  enter Shopee order ID  ->  we check the order live with Shopee (or the list you imported)
//              ->  if valid, we give download links for the notes linked to the order's Item IDs.
// Shopee flow: push notification for a new paid order -> one chat message with the redeem link
//              -> after the buyer redeems (or near the ship-by date) the order is shipped automatically.
// Admin flow:  /admin.html  ->  connect Shopee, upload PDF notes, see the order log, import exports (backup).
// Accounts:    the account store (/acc, served at acc.YOUR-SUBDOMAIN.workers.dev by acc-proxy/) hands out
//              encrypted account stock (src/accounts.js) for account items; same order log and shipping.
// OTP numbers: the OTP page (/otp) rents a HeroSMS phone number for OTP items and shows the SMS code (src/otp.js).

import * as shopee from "./shopee.js";
import * as accounts from "./accounts.js";
import * as otp from "./otp.js";
import * as mailcodes from "./mailcodes.js";

// Imported orders (Seller Centre export): statuses that are NOT allowed to redeem
const BLOCKED_STATUS = ["unpaid", "cancel", "return", "refund", "batal", "belum bayar"];
// Workers KV (free) stores files up to 25 MB each
const MAX_FILE_BYTES = 25 * 1024 * 1024;

// Shopee order statuses (Data Definition → OrderStatus)
const PAID_STATUS = ["READY_TO_SHIP", "PROCESSED", "RETRY_SHIP", "SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED"];
const CANCELLED_STATUS = ["IN_CANCEL", "CANCELLED", "TO_RETURN"];
const SHIPPABLE_STATUS = ["READY_TO_SHIP", "RETRY_SHIP"];
const ALREADY_SHIPPED_STATUS = ["PROCESSED", "SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED"];
// Our own markers: "completed, then returned & refunded" (push completed_scenario = RRAOC),
// and "buyer asked for a return/refund" (push code 29). Shopee status updates never overwrite them.
const REFUNDED = "REFUNDED";
const RETURN_REQUESTED = "RETURN_REQUESTED";
const LOCKED_STATUS = [REFUNDED, RETURN_REQUESTED];

const DAILY_CRON = "0 19 * * *";
// Backup auto-ship: ship unredeemed notes-only orders this long before Shopee's ship_by_date
const SHIP_MARGIN_SEC = 12 * 3600;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    try {
      // ---- Public (buyer) routes ----
      if (path === "/api/config" && method === "GET") {
        return json({ shopName: env.SHOP_NAME || "My PDF", accName: env.ACC_SHOP_NAME || "Account Store", siteKey: env.TURNSTILE_SITE_KEY });
      }
      if (path === "/api/redeem" && method === "POST") {
        return await redeem(request, env, ctx);
      }
      if (path.startsWith("/api/otp/") && method === "POST") {
        return await otpPage(path.slice("/api/otp/".length), request, env, ctx);
      }
      // Microsoft security codes: the Gmail script sends them in, the account store asks for them
      if (path === "/api/mailcodes/push" && method === "POST") {
        return await mailCodesPush(request, env);
      }
      if (path === "/api/mailcodes/get" && method === "POST") {
        return await mailCodesGet(request, env);
      }
      if (path.startsWith("/download/") && method === "GET") {
        return await download(path.slice("/download/".length), env);
      }

      // ---- Shopee routes ----
      if (path === "/shopee/push" && method === "POST") {
        return await shopeePush(request, env, ctx);
      }
      if (path === "/shopee/callback" && method === "GET") {
        return await shopeeCallback(url, env);
      }

      // ---- Admin routes (need password) ----
      if (path.startsWith("/api/admin/")) {
        if (!(await isAdmin(request, env))) return json({ error: "Wrong admin password" }, 401);
        return await admin(path.slice("/api/admin/".length), request, env, url);
      }

      // Anything else: serve the web pages in /public
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(err.message);
      return json({ error: "Server error. Please try again." }, 500);
    }
  },

  // See wrangler.toml [triggers]: once a day (cleanup) and every 10 minutes (Shopee jobs)
  async scheduled(event, env) {
    if (event.cron === DAILY_CRON) {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM download_tokens WHERE expires_at < ?").bind(Date.now()),
        env.DB.prepare("DELETE FROM shopee_auth_state WHERE expires_at < ?").bind(Date.now()),
      ]);
      await otp.cleanup(env);
      return;
    }
    if (!(await shopee.isConnected(env))) return;
    for (const job of [shopee.refreshIfNeeded, catchUpOrders, backupShip]) {
      try {
        await job(env);
      } catch (err) {
        console.error(`Cron ${job.name} failed:`, err.message);
      }
    }
  },
};

// ---------------------------------------------------------------- buyer

async function redeem(request, env, ctx) {
  const body = await request.json().catch(() => ({}));
  const checked = await redeemableOrder(body, request, env);
  if (checked.response) return checked.response;
  const { order, orderId, max } = checked;

  // 5. What does this order get? Shopee orders: PDFs + accounts by Item ID. Imported orders: PDFs by keyword.
  const site = body.site === "acc" ? "acc" : "notes";
  let notes, accLines = [], otpLines = [];
  if (order.source === "shopee") {
    const catalog = await loadCatalog(env);
    const parts = classifyLines(catalog, orderLines(order));
    notes = catalog.notes.filter((n) => parts.pdf.some((line) => noteCovers(n, line)));
    accLines = parts.acc;
    otpLines = parts.otp;
  } else {
    ({ results: notes } = await env.DB.prepare(
      "SELECT id, title, file_name FROM notes WHERE keyword != '' AND instr(lower(?), lower(keyword)) > 0 ORDER BY id"
    ).bind(order.product_name).all());
  }
  const otpUrl = otpLines.length ? `${env.SITE_URL || ""}/otp?order=${orderId}` : "";

  // OTP-only orders are redeemed on the OTP page
  if (notes.length === 0 && accLines.length === 0 && otpUrl) {
    return json({ error: `Please redeem at ${otpUrl}`, redirectUrl: otpUrl }, 409);
  }
  if (notes.length === 0 && accLines.length === 0) {
    const what = site === "acc" ? "no account is" : "no PDF is";
    return json({ error: `Your order is valid, but ${what} linked to this product yet. Please message us on Shopee chat.` }, 404);
  }
  // Each page delivers its own type; mixed orders can redeem both parts on either page
  if (site === "notes" && notes.length === 0) {
    const url = env.ACC_SITE_URL || "";
    return json({ error: `Please redeem at ${url}`, redirectUrl: `${url}/?order=${orderId}` }, 409);
  }
  if (site === "acc" && accLines.length === 0) {
    const url = env.SITE_URL || "";
    return json({ error: `Please redeem at ${url}`, redirectUrl: `${url}/?order=${orderId}` }, 409);
  }

  // 6. Accounts: one per quantity, the same ones every time this order is redeemed
  let accountList = [], outOfStock = false;
  if (accLines.length) {
    const result = await accounts.assignAccounts(env, orderId, accLines);
    accountList = result.accounts.map((a) => ({ email: a.email, password: a.password }));
    outOfStock = result.short;
    if (outOfStock && accountList.length === 0 && notes.length === 0) {
      return json({ error: "Out of stock, please contact the seller on Shopee chat." }, 409);
    }
  }

  // Outlook / Hotmail accounts: a page token so the buyer can fetch Microsoft codes without a new security check
  const msAccounts = accountList.filter((a) => mailcodes.isMicrosoftAccount(a.email));
  const codeToken = msAccounts.length ? await otp.createAccess(env, orderId) : "";
  for (const a of accountList) a.microsoft = mailcodes.isMicrosoftAccount(a.email);

  // 7. Create download links + count this redemption
  const hours = parseInt(env.LINK_HOURS || "24", 10);
  const expiresAt = Date.now() + hours * 3600 * 1000;
  const statements = [];
  const links = [];
  for (const note of notes) {
    const token = randomToken();
    statements.push(
      env.DB.prepare("INSERT INTO download_tokens (token, order_id, note_id, expires_at) VALUES (?, ?, ?, ?)")
        .bind(token, orderId, note.id, expiresAt)
    );
    links.push({ title: note.title, fileName: note.file_name, url: `/download/${token}` });
  }
  statements.push(
    env.DB.prepare(
      `UPDATE orders SET redeem_count = redeem_count + 1, first_redeemed_at = COALESCE(first_redeemed_at, datetime('now')),
         pdf_count = MAX(pdf_count, ?) WHERE order_id = ?`
    ).bind(notes.length, orderId)
  );
  await env.DB.batch(statements);

  // 8. Ship the order on Shopee in the background (buyer doesn't wait for it). Never while accounts are missing.
  //    "out_of_stock" too: after a restock, the buyer's next redeem completes the order and ships it.
  if (order.source === "shopee" && ["", "out_of_stock"].includes(order.ship_status) && !outOfStock) {
    ctx.waitUntil(autoShip(env, orderId));
  }

  return json({
    ok: true,
    orderId,
    product: order.product_name,
    notes: links,
    accounts: accountList,
    outOfStock,
    outOfStockMessage: outOfStock ? "Out of stock, please contact the seller on Shopee chat." : "",
    otpUrl,
    codeToken,
    recoveryEmail: codeToken ? mailcodes.recoveryEmails(env)[0] || "" : "",
    expiresInHours: hours,
    redeemsLeft: max - order.redeem_count - 1,
  });
}

// Steps 1-4 of every redeem (PDF page, account store, OTP page): order ID, security check, real + paid order,
// earlier orders confirmed, redeem limit. Returns { order, orderId, max } or { response } (an error to send back).
async function redeemableOrder(body, request, env) {
  const fail = (data, status) => ({ response: json(data, status) });
  const orderId = cleanOrderId(body.orderId);

  if (!/^[A-Z0-9]{8,25}$/.test(orderId)) {
    return fail({ error: "Please enter a valid Shopee Order ID (letters and numbers only)." }, 400);
  }

  // 1. Security check (Cloudflare Turnstile) — stops bots guessing order IDs
  const human = await checkTurnstile(body.turnstileToken, request, env);
  if (!human) return fail({ error: "Security check failed. Please refresh and try again." }, 403);

  // 2. Is this a real order from your shop? Ask Shopee first, then fall back to imported orders.
  let order = await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(orderId).first();
  const live = await liveOrder(orderId, env);
  if (live) {
    if (LOCKED_STATUS.includes(order?.status)) return fail({ error: statusError(order.status) }, 403);
    if (!PAID_STATUS.includes(live.order_status)) return fail({ error: statusError(live.order_status) }, 403);
    order = await saveShopeeOrder(env, live);
  }
  if (!order) {
    return fail({
      error: "Order not found. If you just paid, please wait a few minutes and try again, or message us on Shopee chat.",
    }, 404);
  }

  // 3. Is it paid and not cancelled/refunded?
  if (order.source === "shopee") {
    if (!PAID_STATUS.includes(order.status)) return fail({ error: statusError(order.status) }, 403);
  } else {
    const status = (order.status || "").toLowerCase();
    if (BLOCKED_STATUS.some((s) => status.includes(s))) {
      return fail({ error: `This order cannot be redeemed (status: ${order.status}).` }, 403);
    }
  }

  // 3b. The buyer's earlier redeemed orders must be confirmed ("Order Received") first
  if (order.source === "shopee" && env.REQUIRE_ORDER_RECEIVED === "1") {
    const pending = await unconfirmedEarlierOrder(env, order);
    if (pending) {
      return fail({
        error: `Please press "Order Received" in Shopee for your previous order ${pending} first, then redeem this order.`,
        pendingOrder: pending,
      }, 403);
    }
  }

  // 4. Redeem limit
  const max = parseInt(env.MAX_REDEEMS || "3", 10);
  if (order.redeem_count >= max) {
    return fail({ error: "This order has already been redeemed. Message us on Shopee chat if you need help." }, 403);
  }

  return { order, orderId, max };
}

// OTP page (/otp). "redeem" = Order ID + security check, gives a page token; "state", "number", "cancel"
// and "again" (another code on the same number) use that token. Each answer has every unit of the order: { orderId, product, units: [...] }.
async function otpPage(route, request, env, ctx) {
  const body = await request.json().catch(() => ({}));
  let order;
  if (route === "redeem") {
    const checked = await redeemableOrder(body, request, env);
    if (checked.response) return checked.response;
    order = checked.order;
  } else {
    const orderSn = await otp.orderForToken(env, body.token);
    if (!orderSn) return json({ error: "This page has expired. Please enter your Order ID again.", expired: true }, 401);
    order = await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(orderSn).first();
    if (!order) return json({ error: "Order not found.", expired: true }, 401);
  }
  // Blocked by the seller in the admin: no numbers, no codes (an open page is closed on its next refresh)
  if (await otp.isBlocked(env, order.order_id)) {
    return json({ error: "This order can't get an OTP number. Please message us on Shopee chat.", expired: true, blocked: true }, 403);
  }

  const catalog = await loadCatalog(env);
  const parts = order.source === "shopee" ? classifyLines(catalog, orderLines(order)) : { pdf: [], acc: [], otp: [] };
  const units = otp.orderUnits(catalog.otpProducts, parts.otp);
  if (!units.length) {
    if (parts.acc.length || parts.pdf.length) {
      const url = parts.acc.length && !parts.pdf.length ? env.ACC_SITE_URL || "" : env.SITE_URL || "";
      return json({ error: `Please redeem at ${url}`, redirectUrl: `${url}/?order=${order.order_id}` }, 409);
    }
    return json({ error: "Your order is valid, but no OTP number is linked to this product yet. Please message us on Shopee chat." }, 404);
  }

  const maxTries = Math.max(parseInt(env.OTP_MAX_TRIES || "3", 10) || 3, 1);
  const minutes = Math.max(parseInt(env.OTP_MINUTES || "20", 10) || 20, 5);
  let token = body.token, error = "";

  if (route === "redeem") {
    token = await otp.createAccess(env, order.order_id);
    await env.DB.prepare(
      "UPDATE orders SET redeem_count = redeem_count + 1, first_redeemed_at = COALESCE(first_redeemed_at, datetime('now')) WHERE order_id = ?"
    ).bind(order.order_id).run();
  } else if (route === "number") {
    const unit = units.find((u) => u.unit === body.unit);
    if (!unit) return json({ error: "Unknown item." }, 400);
    // A number costs money: check with Shopee that the order is still paid (not cancelled meanwhile)
    const live = await liveOrder(order.order_id, env);
    if (live) order = await saveShopeeOrder(env, live);
    if (!PAID_STATUS.includes(order.status)) return json({ error: statusError(order.status) }, 403);
    ({ error = "" } = await otp.rentNumber(env, order.order_id, unit, maxTries, minutes));
  } else if (route === "cancel") {
    ({ error = "" } = await otp.cancelNumber(env, order.order_id, String(body.unit || "")));
  } else if (route === "again") {
    ({ error = "" } = await otp.askAnotherCode(env, order.order_id, String(body.unit || "")));
  } else if (route !== "state") {
    return json({ error: "Not found" }, 404);
  }

  const states = await otp.unitStates(env, order.order_id, units, maxTries);
  // Ship the order on Shopee in the background (whether or not a code arrived; "otp_waiting" = held by an older version)
  if (order.source === "shopee" && ["", "otp_waiting"].includes(order.ship_status)) {
    ctx.waitUntil(autoShip(env, order.order_id));
  }
  return json({ orderId: order.order_id, product: order.product_name, token, units: states, maxTries, error });
}

// ---------------------------------------------------------------- Microsoft security codes

// From the Google Apps Script in your recovery Gmail. Authorization: Bearer MAIL_PUSH_KEY (a secret).
async function mailCodesPush(request, env) {
  if (!env.MAIL_PUSH_KEY) return json({ error: "MAIL_PUSH_KEY is not set on the site." }, 503);
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(env.MAIL_PUSH_KEY)),
  ]);
  if (!crypto.subtle.timingSafeEqual(a, b)) return json({ error: "Wrong key" }, 401);
  const result = await mailcodes.push(env, await request.json().catch(() => ({})));
  return json(result, result.error ? 403 : 200);
}

// Account store: { token, email } -> the recent codes for that account (only one delivered to this order)
async function mailCodesGet(request, env) {
  const body = await request.json().catch(() => ({}));
  const orderSn = await otp.orderForToken(env, body.token);
  if (!orderSn) return json({ error: "This page has expired. Please enter your Order ID again.", expired: true }, 401);
  const order = await env.DB.prepare("SELECT status FROM orders WHERE order_id = ?").bind(orderSn).first();
  if (!order || !PAID_STATUS.includes(order.status)) return json({ error: statusError(order ? order.status : "") }, 403);
  const delivered = (await env.DB.prepare("SELECT email FROM account_stock WHERE order_sn = ? AND status = 'delivered'")
    .bind(orderSn).all()).results.map((r) => r.email);
  const result = await mailcodes.codesFor(env, orderSn, body.email, delivered);
  return json(result, result.error ? 403 : 200);
}

// Statuses where the buyer can press "Order Received" but hasn't yet
const AWAITING_RECEIVED_STATUS = ["SHIPPED", "TO_CONFIRM_RECEIVE"];

// An earlier order of the same buyer that was redeemed and shipped but not confirmed yet, or null.
// Checks Shopee live (statuses change when the buyer presses "Order Received"); falls back to saved statuses.
async function unconfirmedEarlierOrder(env, order) {
  if (!order.buyer_user_id) return null;
  const { results } = await env.DB.prepare(
    `SELECT order_id, status FROM orders
     WHERE source = 'shopee' AND buyer_user_id = ? AND order_id != ?
       AND (redeem_count > 0 OR EXISTS (SELECT 1 FROM account_stock a WHERE a.order_sn = orders.order_id AND a.status = 'delivered'))
       AND status NOT IN ('COMPLETED', 'CANCELLED', 'IN_CANCEL', 'TO_RETURN', '${REFUNDED}', '${RETURN_REQUESTED}')
     ORDER BY COALESCE(first_redeemed_at, updated_at) LIMIT 20`
  ).bind(order.buyer_user_id, order.order_id).all();
  if (!results.length) return null;

  let statuses = new Map(results.map((r) => [r.order_id, r.status]));
  try {
    for (const live of await shopee.getOrderDetails(env, results.map((r) => r.order_id))) {
      const saved = await saveShopeeOrder(env, live); // keeps the order log up to date too
      statuses.set(saved.order_id, saved.status);
    }
  } catch (err) {
    console.error("Earlier-order check used saved statuses:", err.message);
  }
  for (const r of results) {
    if (AWAITING_RECEIVED_STATUS.includes(statuses.get(r.order_id))) return r.order_id;
  }
  return null;
}

// The order straight from Shopee, or null (not connected, not found, or Shopee unreachable)
async function liveOrder(orderId, env) {
  if (!(await shopee.isConnected(env))) return null;
  try {
    const [order] = await shopee.getOrderDetails(env, [orderId]);
    return order || null;
  } catch (err) {
    console.error("Live order check failed:", err.message);
    return null;
  }
}

function statusError(status) {
  if (status === "UNPAID" || status === "PENDING") return "This order is not paid yet. Please try again after payment.";
  if (status === RETURN_REQUESTED) return "A return/refund was requested for this order, so it cannot be redeemed. Please message us on Shopee chat.";
  if (status === REFUNDED || CANCELLED_STATUS.includes(status)) return "This order was cancelled or refunded and cannot be redeemed.";
  return `This order cannot be redeemed (status: ${status}).`;
}

async function download(token, env) {
  if (!/^[a-f0-9]{48}$/.test(token)) return text("Invalid download link.", 404);

  const row = await env.DB.prepare(
    "SELECT t.expires_at, n.file_key, n.file_name FROM download_tokens t JOIN notes n ON n.id = t.note_id WHERE t.token = ?"
  ).bind(token).first();

  if (!row) return text("This download link is invalid. Please redeem your order again.", 404);
  if (row.expires_at < Date.now()) return text("This download link has expired. Please redeem your order again.", 410);

  const { value, metadata } = await env.NOTES.getWithMetadata(row.file_key, { type: "stream" });
  if (!value) return text("File missing. Please message the seller on Shopee chat.", 404);

  return new Response(value, {
    headers: {
      "Content-Type": metadata?.contentType || "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.file_name)}`,
      "Cache-Control": "no-store",
    },
  });
}

// ---------------------------------------------------------------- shopee: connect + push

async function shopeeCallback(url, env) {
  try {
    await shopee.handleCallback(url, env);
    return Response.redirect(`${env.SITE_URL}/admin.html?shopee=connected`, 302);
  } catch (err) {
    console.error("Shopee connect failed:", err.message);
    return text(`Could not connect Shopee: ${err.message}`, 400);
  }
}

// Shopee wants a fast 2xx with an EMPTY body; real work runs after we reply
async function shopeePush(request, env, ctx) {
  const raw = await request.text();
  const auth = request.headers.get("Authorization") || "";

  // The console's "Verify" button sends {"code":0,"data":{"verify_info":"..."}} and wants 2xx + empty body.
  // Its signature doesn't follow the normal rule, and code 0 makes us do nothing, so it's safe to just say OK.
  if (isVerifyPing(raw)) {
    console.log("Shopee push URL verification received");
    return new Response(null, { status: 200 });
  }
  const configured = `${env.SITE_URL}/shopee/push`;
  const matched = await shopee.verifyPush([configured, `${configured}/`, request.url], raw, auth, env);
  if (!matched) {
    // Never log keys or the signature itself — just enough to see why it failed
    console.warn(`Push rejected: auth header ${auth ? `${auth.length} chars` : "missing"}, body ${raw.length} chars, url ${request.url}`);
    if (auth) console.warn(`Push signature check: ${await shopee.diagnosePush([configured, `${configured}/`, request.url], raw, auth, env)}`);
    // The body of a rejected push is not secret (no keys in it) and shows what Shopee's test sends
    console.warn(`Push body: ${raw.slice(0, 300)}`);
    return new Response("Invalid signature", { status: 401 });
  }
  if (matched === "partner" && env.SHOPEE_PUSH_KEY) console.log("Push signed with the API partner key (not the push key)");

  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return new Response(null, { status: 200 });
  }
  const ownShop = String(msg.shop_id) === String(env.SHOPEE_SHOP_ID);
  const later = (promise) => ctx.waitUntil(promise.catch((err) => console.error(`Push ${msg.code} handling failed:`, err.message)));

  // Code 3 = order status update, 29 = return/refund update (own shop only).
  // Code 12 = authorization expiring soon (has no shop_id; our shop is in data.shop_expire_soon).
  // Any other code: signature was fine, so just say OK.
  if (msg.code === 3 && ownShop && msg.data?.ordersn) later(handleOrderStatus(env, msg.data));
  else if (msg.code === 29 && ownShop && msg.data?.order_sn) later(handleReturn(env, msg.data));
  else if (msg.code === 12 && msg.data) later(shopee.saveAuthExpiry(env, msg.data));
  return new Response(null, { status: 200 });
}

function isVerifyPing(raw) {
  try {
    const msg = JSON.parse(raw);
    return msg.code === 0 && typeof msg.data?.verify_info === "string" && Object.keys(msg).length <= 3;
  } catch {
    return false;
  }
}

// Buyer asked for a return/refund: block redeeming, kill any download links, flag it in the order log
async function handleReturn(env, { order_sn }) {
  const orderId = cleanOrderId(order_sn);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO orders (order_id, status, source, updated_at) VALUES (?, ?, 'shopee', datetime('now'))
       ON CONFLICT(order_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at
       WHERE orders.status != ?`
    ).bind(orderId, RETURN_REQUESTED, REFUNDED),
    env.DB.prepare("DELETE FROM download_tokens WHERE order_id = ?").bind(orderId),
  ]);
}

async function handleOrderStatus(env, { ordersn, status, completed_scenario }) {
  const orderId = cleanOrderId(ordersn);

  // Cancelled / returned / refunded: block redeeming and kill any download links
  if (CANCELLED_STATUS.includes(status) || (status === "COMPLETED" && completed_scenario === "RRAOC")) {
    await env.DB.batch([
      env.DB.prepare("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE order_id = ?")
        .bind(status === "COMPLETED" ? REFUNDED : status, orderId),
      env.DB.prepare("DELETE FROM download_tokens WHERE order_id = ?").bind(orderId),
    ]);
    return;
  }

  // Newly paid: fetch the full order (items, buyer) and send the chat message
  if (status === "READY_TO_SHIP") {
    const [order] = await shopee.getOrderDetails(env, [orderId]);
    if (order) await maybeSendChat(env, await saveShopeeOrder(env, order));
    return;
  }

  // Anything else: just keep the status up to date for orders we already know
  await env.DB.prepare(
    "UPDATE orders SET status = ?, updated_at = datetime('now') WHERE order_id = ? AND source = 'shopee' AND status NOT IN (?, ?)"
  ).bind(status, orderId, ...LOCKED_STATUS).run();
}

// Insert/update a Shopee order from get_order_detail. Returns the saved row.
async function saveShopeeOrder(env, o) {
  const items = (o.item_list || []).filter((i) => (i.cancelled_qty || 0) < (i.model_quantity_purchased || 1));
  const itemIds = toIdList(items.map((i) => String(i.item_id)));
  const models = toIdList(items.map((i) => `${i.item_id}:${i.model_id || 0}`));
  const qty = {};
  for (const i of items) {
    const key = `${i.item_id}:${i.model_id || 0}`;
    qty[key] = (qty[key] || 0) + (i.model_quantity_purchased || 1) - (i.cancelled_qty || 0);
  }
  const product = items.map((i) => (i.model_name ? `${i.item_name} - ${i.model_name}` : i.item_name)).join(" | ").slice(0, 2000);
  return env.DB.prepare(
    `INSERT INTO orders (order_id, status, product_name, source, item_ids, models, line_qty, buyer_user_id, ship_by_date, updated_at)
     VALUES (?, ?, ?, 'shopee', ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(order_id) DO UPDATE SET
       status = CASE WHEN orders.status IN ('${REFUNDED}', '${RETURN_REQUESTED}') THEN orders.status ELSE excluded.status END,
       product_name = excluded.product_name, source = 'shopee', item_ids = excluded.item_ids, models = excluded.models,
       line_qty = excluded.line_qty, buyer_user_id = excluded.buyer_user_id, ship_by_date = excluded.ship_by_date,
       updated_at = excluded.updated_at
     RETURNING *`
  ).bind(cleanOrderId(o.order_sn), o.order_status, product, itemIds, models, JSON.stringify(qty),
    o.buyer_user_id || null, o.ship_by_date || null).first();
}

// ---------------------------------------------------------------- matching notes to orders

// Notes linked by Item ID (with their optional variation limits)
async function linkedNotes(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, title, file_name, item_ids, model_ids FROM notes WHERE item_ids != '' ORDER BY id"
  ).all();
  return results;
}

// What was bought: [{ item, model, qty }]. Orders saved before variation support only know the item (model null).
function orderLines(order) {
  let qty = {};
  try { qty = JSON.parse(order.line_qty || "{}"); } catch {}
  const models = idList(order.models);
  if (models.length) return models.map((m) => ({ item: m.split(":")[0], model: m.split(":")[1], qty: qty[m] || 1 }));
  return idList(order.item_ids).map((item) => ({ item, model: null, qty: 1 }));
}

// Everything that can be delivered: PDFs (notes), account items and OTP items
async function loadCatalog(env) {
  const [notes, accKeys, otpProducts] = await Promise.all([linkedNotes(env), accounts.accountKeys(env), otp.loadProducts(env)]);
  return { notes, accKeys, otpProducts };
}

// Split an order's lines into PDF lines, account lines, OTP lines and lines we deliver nothing for
function classifyLines(catalog, lines) {
  const pdf = [], acc = [], otpLines = [], other = [];
  for (const line of lines) {
    if (accounts.isAccountLine(catalog.accKeys, line)) acc.push(line);
    else if (otp.isOtpLine(catalog.otpProducts, line)) otpLines.push(line);
    else if (lineHasNotes(catalog.notes, line)) pdf.push(line);
    else other.push(line);
  }
  return { pdf, acc, otp: otpLines, other };
}

// A note covers a bought line if it lists the item AND (it has no variations for that item, or lists this one)
function noteCovers(note, line) {
  if (!idList(note.item_ids).includes(line.item)) return false;
  const limits = idList(note.model_ids).filter((m) => m.startsWith(`${line.item}:`));
  return limits.length === 0 || line.model === null || limits.includes(`${line.item}:${line.model}`);
}

const lineHasNotes = (notes, line) => notes.some((n) => noteCovers(n, line));

// ---------------------------------------------------------------- shopee: chat

// One chat per order, only for paid orders that contain a PDF, account or OTP item.
// PDF orders get CHAT_MESSAGE, account orders CHAT_MESSAGE_ACC, OTP orders CHAT_MESSAGE_OTP, mixed orders one message with all.
// An empty message in wrangler.toml turns chat off for that type.
// Paid but NOT completed yet: a completed order never gets the auto chat
const CHAT_STATUS = PAID_STATUS.filter((s) => s !== "COMPLETED");

async function maybeSendChat(env, order, catalog) {
  if (!order || !CHAT_STATUS.includes(order.status) || !order.buyer_user_id) return;
  catalog = catalog || (await loadCatalog(env));
  const parts = classifyLines(catalog, orderLines(order));
  const sn = encodeURIComponent(order.order_id);
  const pieces = [];
  if (parts.pdf.length && String(env.CHAT_MESSAGE || "").trim()) {
    pieces.push(env.CHAT_MESSAGE.replaceAll("{link}", `${env.SITE_URL}/?order=${sn}`));
  }
  if (parts.acc.length && String(env.CHAT_MESSAGE_ACC || "").trim()) {
    pieces.push(env.CHAT_MESSAGE_ACC.replaceAll("{link}", `${env.ACC_SITE_URL}/?order=${sn}`));
  }
  if (parts.otp.length && String(env.CHAT_MESSAGE_OTP || "").trim()) {
    pieces.push(env.CHAT_MESSAGE_OTP.replaceAll("{link}", `${env.SITE_URL}/otp?order=${sn}`));
  }
  if (!pieces.length) return;

  // Claim the order first, so a repeated push can never send a second message
  const claim = await env.DB.prepare("UPDATE orders SET chat_status = 'sending' WHERE order_id = ? AND chat_status = ''")
    .bind(order.order_id).run();
  if (claim.meta.changes !== 1) return;

  const message = pieces.join("\n\n");
  try {
    // Order card first, so the message also reaches buyers who never chatted with the shop
    await shopee.sendOrderCard(env, order.buyer_user_id, order.order_id);
    await shopee.sendChat(env, order.buyer_user_id, message);
    await env.DB.prepare(
      "UPDATE orders SET chat_status = 'sent', last_error = CASE WHEN last_error LIKE 'Chat:%' THEN '' ELSE last_error END WHERE order_id = ?"
    ).bind(order.order_id).run();
    return "sent";
  } catch (err) {
    await env.DB.prepare("UPDATE orders SET chat_status = 'failed', last_error = ? WHERE order_id = ?")
      .bind(`Chat: ${err.message}`.slice(0, 500), order.order_id).run();
    return "failed";
  }
}

// After you add the FIRST accounts for an item (or link it to HeroSMS): paid orders of that item that came in
// earlier never got a chat (it wasn't an account/OTP item yet). Send it now — once each, at most 10 per click (Cloudflare limits).
async function sendWaitingChats(env, itemId) {
  const paid = CHAT_STATUS.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT * FROM orders WHERE source = 'shopee' AND chat_status = '' AND buyer_user_id IS NOT NULL
       AND instr(item_ids, ?) > 0 AND status IN (${paid}) ORDER BY COALESCE(updated_at, imported_at) LIMIT 10`
  ).bind(`,${itemId},`, ...CHAT_STATUS).all();
  if (!results.length) return { sent: 0, failed: 0 };
  // These orders may be old: ask Shopee for their status now, so one completed meanwhile gets no chat
  let orders = results;
  try {
    const live = await shopee.getOrderDetails(env, results.map((o) => o.order_id));
    orders = await Promise.all(live.map((o) => saveShopeeOrder(env, o)));
  } catch (err) {
    console.error(`Waiting chats: can't check order status: ${err.message}`);
    return { sent: 0, failed: 0 };
  }
  const catalog = await loadCatalog(env);
  let sent = 0, failed = 0;
  for (const order of orders) {
    const result = await maybeSendChat(env, order, catalog);
    if (result === "sent") sent++;
    else if (result === "failed") failed++;
  }
  return { sent, failed };
}

// ---------------------------------------------------------------- shopee: shipping

// manual = admin pressed "Retry ship" (also allowed after failed/manual/needs_tracking).
// Automatic shipping also picks up "out_of_stock" orders (redeem only calls it once all accounts are handed out;
// the backup job only looks at "" orders, so an out-of-stock order is never retried in a loop).
// "otp_waiting" = OTP orders held by an older version; they ship now like any other order.
async function autoShip(env, orderId, manual = false) {
  const from = manual
    ? ["", "shipping", "failed", "manual", "needs_tracking", "skipped", "not_notes", "out_of_stock", "otp_waiting"]
    : ["", "out_of_stock", "otp_waiting"];
  const claim = await env.DB.prepare(
    `UPDATE orders SET ship_status = 'shipping' WHERE order_id = ? AND source = 'shopee' AND ship_status IN (${from.map(() => "?").join(",")})`
  ).bind(orderId, ...from).run();
  if (claim.meta.changes !== 1) return { status: "skipped", error: "Already shipped or being shipped" };

  let result;
  try {
    result = await shipNow(env, orderId);
  } catch (err) {
    result = { status: "failed", error: err.message };
  }
  await env.DB.prepare(
    `UPDATE orders SET ship_status = ?,
       last_error = CASE WHEN ? != '' THEN ? WHEN last_error LIKE 'Ship:%' THEN '' ELSE last_error END,
       shipped_at = CASE WHEN ? = 'shipped' THEN datetime('now') ELSE shipped_at END,
       updated_at = datetime('now')
     WHERE order_id = ?`
  ).bind(result.status, result.error || "", `Ship: ${result.error || ""}`.slice(0, 500), result.status, orderId).run();
  if (result.error) console.error(`Ship ${orderId}: ${result.error}`);
  return result;
}

async function shipNow(env, orderId) {
  const [order] = await shopee.getOrderDetails(env, [orderId]);
  if (!order) return { status: "failed", error: "Order not found on Shopee" };
  const saved = await saveShopeeOrder(env, order);

  if (ALREADY_SHIPPED_STATUS.includes(order.order_status)) return { status: "shipped" };
  if (!SHIPPABLE_STATUS.includes(order.order_status)) return { status: "skipped", error: `Order status is ${order.order_status}` };

  // Only orders where EVERY (not cancelled) item is a PDF item, or EVERY item is an account item, or EVERY item is an OTP item
  const catalog = await loadCatalog(env);
  const parts = classifyLines(catalog, orderLines(saved));
  const kinds = [parts.pdf, parts.acc, parts.otp].filter((l) => l.length).length;
  if (!kinds) return { status: "not_notes" };
  if (parts.other.length) return { status: "manual", error: "Order also has non-PDF items — ship it yourself in Seller Centre" };
  if (kinds > 1) return { status: "manual", error: "Order has more than one kind of item (PDF / account / OTP) — ship it yourself in Seller Centre" };
  if ((order.package_list || []).length > 1) return { status: "manual", error: "Order has several packages — ship it yourself in Seller Centre" };
  // OTP orders ship right away, code or no code: an unshipped order would be auto-cancelled and refunded by Shopee.
  // If the buyer never gets a code, the order is simply left as it is.
  // Accounts must all be handed out before shipping (also reserves them if the buyer hasn't redeemed yet)
  if (parts.acc.length) {
    const { short } = await accounts.assignAccounts(env, orderId, parts.acc);
    if (short) return { status: "out_of_stock", error: "Out of stock — add accounts, then press Retry ship" };
  }

  // Send only what Shopee says it needs. Never make up a tracking number.
  const need = (await shopee.getShippingParameter(env, orderId)).info_needed || {};
  const methods = ["non_integrated", "dropoff", "pickup"].filter((m) => Array.isArray(need[m]));
  const free = methods.find((m) => need[m].length === 0);
  if (!free) {
    const asks = methods.map((m) => `${m}: ${need[m].join(", ")}`).join("; ") || "nothing returned";
    const tracking = methods.some((m) => need[m].some((f) => /tracking/i.test(f)));
    return { status: tracking ? "needs_tracking" : "manual", error: `Shopee asks for ${asks}` };
  }
  await shopee.shipOrder(env, { order_sn: orderId, [free]: {} });
  return { status: "shipped" };
}

// ---------------------------------------------------------------- shopee: cron jobs

// Paid orders updated in the last 24 hours that we never saw (missed push). Also orders already moved past
// "To Ship" (e.g. shipped by hand in Seller Centre), so the buyer still gets the chat.
const CATCH_UP_HOURS = 24;
const CATCH_UP_STATUS = ["READY_TO_SHIP", "PROCESSED", "SHIPPED"];

async function catchUpOrders(env) {
  const now = Math.floor(Date.now() / 1000);
  const sns = new Set();
  for (const status of CATCH_UP_STATUS) {
    for (const o of await shopee.listOrders(env, { status, fromSec: now - CATCH_UP_HOURS * 3600, toSec: now })) {
      sns.add(cleanOrderId(o.order_sn));
    }
  }
  if (!sns.size) return;

  // Which of them are new (checked in groups: D1 allows 100 values per query)
  const all = [...sns];
  const missing = [];
  for (let i = 0; i < all.length; i += 90) {
    const part = all.slice(i, i + 90);
    const { results } = await env.DB.prepare(
      `SELECT order_id FROM orders WHERE source = 'shopee' AND order_id IN (${part.map(() => "?").join(",")})`
    ).bind(...part).all();
    const known = new Set(results.map((r) => r.order_id));
    missing.push(...part.filter((sn) => !known.has(sn)));
  }
  if (!missing.length) return;

  // At most 20 new orders per run (Cloudflare limits); the rest come on the next run
  const catalog = await loadCatalog(env);
  const details = await shopee.getOrderDetails(env, missing.slice(0, 20));
  for (const o of details) {
    const row = await saveShopeeOrder(env, o);
    await maybeSendChat(env, row, catalog);
  }
}

// Notes-only orders nobody redeemed: ship them before Shopee's deadline
async function backupShip(env) {
  const deadline = Math.floor(Date.now() / 1000) + SHIP_MARGIN_SEC;
  const { results } = await env.DB.prepare(
    `SELECT order_id FROM orders
     WHERE source = 'shopee' AND ship_status = '' AND status IN ('READY_TO_SHIP', 'RETRY_SHIP')
       AND item_ids != '' AND ship_by_date IS NOT NULL AND ship_by_date <= ?
     ORDER BY ship_by_date LIMIT 5`
  ).bind(deadline).all();
  for (const r of results) await autoShip(env, r.order_id);
}

// ---------------------------------------------------------------- admin

async function admin(route, request, env, url) {
  const method = request.method;

  // Check password only (used by the login box)
  if (route === "ping") return json({ ok: true });

  // Shopee connection status (never returns the tokens)
  if (route === "shopee/status" && method === "GET") {
    return json(await shopee.status(env));
  }

  // Make a fresh "Connect Shopee shop" link
  if (route === "shopee/connect" && method === "POST") {
    if (!env.SHOPEE_PARTNER_ID || !env.SHOPEE_PARTNER_KEY) {
      return json({ error: "Set SHOPEE_PARTNER_ID in wrangler.toml and the SHOPEE_PARTNER_KEY secret first." }, 400);
    }
    return json({ url: await shopee.createAuthLink(env) });
  }

  // Variations of a Shopee item, for the "Load variations" button
  if (route === "shopee/models" && method === "GET") {
    const [itemId] = cleanItemIds(url.searchParams.get("item_id"));
    if (!itemId) return json({ error: "Enter a valid Item ID." }, 400);
    if (!(await shopee.isConnected(env))) return json({ error: "Connect the Shopee shop first (top of this page)." }, 400);
    try {
      return json({ itemId, models: await shopee.getModelList(env, itemId) });
    } catch (err) {
      return json({ error: `Shopee: ${err.message}` }, 502);
    }
  }

  // Import orders: { orders: [{ orderId, status, productName }] }
  if (route === "orders/import" && method === "POST") {
    const body = await request.json();
    const rows = Array.isArray(body.orders) ? body.orders : [];
    const valid = rows
      .map((r) => ({ id: cleanOrderId(r.orderId), status: String(r.status || "").slice(0, 60), product: String(r.productName || "").slice(0, 2000) }))
      .filter((r) => /^[A-Z0-9]{8,25}$/.test(r.id));

    // Save in groups of 50 (Cloudflare limit-friendly). Orders that came from Shopee keep Shopee's data.
    for (let i = 0; i < valid.length; i += 50) {
      const chunk = valid.slice(i, i + 50).map((r) =>
        env.DB.prepare(
          `INSERT INTO orders (order_id, status, product_name) VALUES (?, ?, ?)
           ON CONFLICT(order_id) DO UPDATE SET status = excluded.status, product_name = excluded.product_name
           WHERE orders.source = 'import' AND orders.status NOT IN (?, ?)`
        ).bind(r.id, r.status, r.product, ...LOCKED_STATUS)
      );
      await env.DB.batch(chunk);
    }
    return json({ ok: true, saved: valid.length, skipped: rows.length - valid.length });
  }

  // List / search orders
  if (route === "orders" && method === "GET") {
    const q = cleanOrderId(url.searchParams.get("q") || "");
    const order = "ORDER BY COALESCE(updated_at, imported_at) DESC LIMIT 100";
    const cols = `*, (SELECT COUNT(*) FROM account_stock a WHERE a.order_sn = orders.order_id AND a.status = 'delivered') AS acc_count,
      (SELECT COUNT(*) FROM otp_rentals r WHERE r.order_sn = orders.order_id AND r.status = 'received') AS otp_count`;
    const stmt = q
      ? env.DB.prepare(`SELECT ${cols} FROM orders WHERE order_id LIKE ? ${order}`).bind(`%${q}%`)
      : env.DB.prepare(`SELECT ${cols} FROM orders ${order}`);
    const { results } = await stmt.all();
    const stats = await env.DB.prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN redeem_count > 0 THEN 1 ELSE 0 END) AS redeemed,
         SUM(CASE WHEN ship_status = 'shipped' THEN 1 ELSE 0 END) AS shipped,
         SUM(CASE WHEN ship_status IN ('failed', 'manual', 'needs_tracking', 'out_of_stock') OR status = '${RETURN_REQUESTED}' THEN 1 ELSE 0 END) AS attention
       FROM orders`
    ).first();
    return json({ orders: results, stats });
  }

  // Ask Shopee about one order now. Paid -> saved (and the chat sent if it never was). Unpaid/unknown -> just the answer.
  if (route === "orders/fetch" && method === "POST") {
    const orderId = cleanOrderId((await request.json()).orderId);
    if (!/^[A-Z0-9]{8,25}$/.test(orderId)) return json({ error: "Enter a valid Order ID." }, 400);
    if (!(await shopee.isConnected(env))) return json({ error: "The Shopee shop is not connected." }, 400);
    let live;
    try {
      [live] = await shopee.getOrderDetails(env, [orderId]);
    } catch (err) {
      return json({ error: `Shopee: ${err.message}` }, 502);
    }
    if (!live) return json({ found: false, orderId });
    if (!PAID_STATUS.includes(live.order_status) && !CANCELLED_STATUS.includes(live.order_status)) {
      return json({ found: true, orderId, status: live.order_status, saved: false });
    }
    const row = await saveShopeeOrder(env, live);
    const chat = await maybeSendChat(env, row);
    return json({ found: true, orderId, status: live.order_status, saved: true, chat: chat || "" });
  }

  // Ship an order now (retry after a failure)
  if (route === "orders/ship" && method === "POST") {
    const { orderId } = await request.json();
    return json(await autoShip(env, cleanOrderId(orderId), true));
  }

  // Send the chat again, only for an order whose chat failed (admin clicks "Resend chat")
  if (route === "orders/resend-chat" && method === "POST") {
    const id = cleanOrderId((await request.json()).orderId);
    const reopened = await env.DB.prepare("UPDATE orders SET chat_status = '' WHERE order_id = ? AND chat_status = 'failed'").bind(id).run();
    if (reopened.meta.changes !== 1) return json({ error: "Only an order whose chat failed can be resent." }, 400);
    await maybeSendChat(env, await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(id).first());
    const after = await env.DB.prepare("SELECT chat_status, last_error FROM orders WHERE order_id = ?").bind(id).first();
    if (after.chat_status === "sent") return json({ ok: true });
    if (after.chat_status === "") {
      // Nothing was sent (e.g. not paid, or no PDF/account item): keep it marked as failed
      await env.DB.prepare("UPDATE orders SET chat_status = 'failed' WHERE order_id = ? AND chat_status = ''").bind(id).run();
      return json({ error: "Not sent: the order isn't paid, or it has no PDF or account item." }, 400);
    }
    return json({ error: after.last_error || "Chat failed again." }, 502);
  }

  // Reset an order's redeem count (customer support)
  if (route === "orders/reset" && method === "POST") {
    const { orderId } = await request.json();
    await env.DB.prepare("UPDATE orders SET redeem_count = 0 WHERE order_id = ?").bind(cleanOrderId(orderId)).run();
    return json({ ok: true });
  }

  // Delete an order
  if (route === "orders/delete" && method === "POST") {
    const { orderId } = await request.json();
    await env.DB.prepare("DELETE FROM orders WHERE order_id = ?").bind(cleanOrderId(orderId)).run();
    return json({ ok: true });
  }

  // List notes
  if (route === "notes" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM notes ORDER BY id DESC").all();
    return json({ notes: results });
  }

  // Upload a note (form fields: title, itemIds and/or keyword, optional variations JSON, file)
  if (route === "notes" && method === "POST") {
    const form = await request.formData();
    const title = String(form.get("title") || "").trim();
    const keyword = String(form.get("keyword") || "").trim();
    const items = cleanItemIds(form.get("itemIds"));
    const itemIds = toIdList(items);
    const variations = cleanVariations(form.get("variations"), items);
    const file = form.get("file");
    if (!title || !file || typeof file === "string") {
      return json({ error: "Title and file are required." }, 400);
    }
    if (!itemIds && !keyword) {
      return json({ error: "Enter at least one Shopee Item ID (or a keyword for imported orders)." }, 400);
    }
    if (file.size > MAX_FILE_BYTES) {
      return json({ error: "File is too big. Maximum is 25 MB — please compress the PDF first." }, 400);
    }
    const key = `${randomToken().slice(0, 16)}-${file.name}`;
    await env.NOTES.put(key, await file.arrayBuffer(), { metadata: { contentType: file.type || "application/octet-stream" } });
    await env.DB.prepare(
      "INSERT INTO notes (title, keyword, file_key, file_name, item_ids, model_ids, model_labels) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(title, keyword, key, file.name, itemIds, variations.modelIds, variations.labels).run();
    return json({ ok: true });
  }

  // Replace a note's file (form fields: id, file). Download links point to the note, so open links get the new file.
  if (route === "notes/file" && method === "POST") {
    const form = await request.formData();
    const id = Number(form.get("id"));
    const file = form.get("file");
    if (!id || !file || typeof file === "string") return json({ error: "Choose the new file." }, 400);
    if (file.size > MAX_FILE_BYTES) {
      return json({ error: "File is too big. Maximum is 25 MB — please compress the PDF first." }, 400);
    }
    const note = await env.DB.prepare("SELECT file_key FROM notes WHERE id = ?").bind(id).first();
    if (!note) return json({ error: "This PDF no longer exists." }, 404);
    const key = `${randomToken().slice(0, 16)}-${file.name}`;
    await env.NOTES.put(key, await file.arrayBuffer(), { metadata: { contentType: file.type || "application/octet-stream" } });
    await env.DB.prepare("UPDATE notes SET file_key = ?, file_name = ? WHERE id = ?").bind(key, file.name, id).run();
    await env.NOTES.delete(note.file_key);
    return json({ ok: true, fileName: file.name });
  }

  // Change the title, Item IDs, variations and keyword of one note ({ id, title }) or of a group of notes
  // ({ notes: [{ id, title }, ...] }, all saved together). The files stay the same.
  if (route === "notes/links" && method === "POST") {
    const { id, title, notes, itemIds, keyword, variations } = await request.json();
    const list = (Array.isArray(notes) ? notes : [{ id, title }])
      .map((n) => ({ id: Number(n && n.id), title: String((n && n.title) || "").trim().slice(0, 300) }))
      .filter((n) => n.id > 0);
    if (!list.length || list.length > 200) return json({ error: "No PDF to save." }, 400);
    const items = cleanItemIds(itemIds);
    const kw = String(keyword || "").trim();
    if (!items.length && !kw) return json({ error: "Enter at least one Shopee Item ID (or a keyword for imported orders)." }, 400);
    const v = cleanVariations(variations, items);
    await env.DB.batch(list.map((n) => env.DB.prepare(
      "UPDATE notes SET title = COALESCE(NULLIF(?, ''), title), item_ids = ?, model_ids = ?, model_labels = ?, keyword = ? WHERE id = ?"
    ).bind(n.title, toIdList(items), v.modelIds, v.labels, kw, n.id)));
    return json({ ok: true });
  }

  // ---- OTP numbers (HeroSMS). The API key is a secret and never sent to the admin page.

  // Balance, or why HeroSMS can't be reached
  if (route === "otp/status" && method === "GET") {
    if (!env.HEROSMS_API_KEY) return json({ keySet: false });
    try {
      return json({ keySet: true, balance: await otp.getBalance(env) });
    } catch (err) {
      return json({ keySet: true, error: err.message });
    }
  }

  // HeroSMS countries + services, for the "link a product" form
  if (route === "otp/options" && method === "GET") {
    try {
      const [countries, services] = await Promise.all([otp.getCountries(env), otp.getServices(env)]);
      return json({ countries, services });
    } catch (err) {
      return json({ error: `HeroSMS: ${err.message}` }, 502);
    }
  }

  // Current price + free numbers for one service and country
  if (route === "otp/price" && method === "GET") {
    const service = String(url.searchParams.get("service") || "").trim();
    const country = parseInt(url.searchParams.get("country"), 10);
    if (!service || !Number.isInteger(country)) return json({ error: "Choose a service and a country." }, 400);
    try {
      const [price, offers] = await Promise.all([otp.getPrice(env, service, country), otp.getOffers(env, service, country)]);
      return json({ price, offers });
    } catch (err) {
      return json({ error: `HeroSMS: ${err.message}` }, 502);
    }
  }

  if (route === "otp/products" && method === "GET") {
    return json({ products: await otp.loadProducts(env) });
  }

  // Link an Item ID (optionally one variation) to a HeroSMS service + country. Saving the same item + variation again updates it.
  // { itemId, modelId?, modelLabel?, service, serviceName?, country, countryName?, maxPrice?, label? }
  if (route === "otp/products" && method === "POST") {
    const b = await request.json();
    const [itemId] = cleanItemIds(b.itemId);
    if (!itemId) return json({ error: "Enter a valid Shopee Item ID." }, 400);
    const modelId = /^\d{1,20}$/.test(String(b.modelId || "")) ? String(b.modelId) : "";
    const service = String(b.service || "").trim();
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(service)) return json({ error: "Choose a HeroSMS service." }, 400);
    const country = parseInt(b.country, 10);
    if (!Number.isInteger(country) || country < 0) return json({ error: "Choose a country." }, 400);
    let maxPrice = null;
    if (b.maxPrice !== undefined && b.maxPrice !== null && String(b.maxPrice).trim() !== "") {
      maxPrice = Number(b.maxPrice);
      if (!(maxPrice > 0)) return json({ error: "Max price must be more than 0 (or empty = any price)." }, 400);
    }
    await env.DB.prepare(
      `INSERT INTO otp_products (item_id, model_id, model_label, service, service_name, country, country_name, max_price, label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_id, model_id) DO UPDATE SET model_label = excluded.model_label, service = excluded.service,
         service_name = excluded.service_name, country = excluded.country, country_name = excluded.country_name,
         max_price = excluded.max_price, label = excluded.label`
    ).bind(itemId, modelId, modelId ? String(b.modelLabel || `Model ${modelId}`).slice(0, 100) : "", service,
      String(b.serviceName || "").slice(0, 100), country, String(b.countryName || "").slice(0, 100), maxPrice,
      String(b.label || "").trim().slice(0, 100)).run();
    const chats = await sendWaitingChats(env, itemId);
    return json({ ok: true, chatsSent: chats.sent, chatsFailed: chats.failed });
  }

  // Unlink a product (numbers already rented stay in the log)
  if (route === "otp/products/delete" && method === "POST") {
    const { id } = await request.json();
    await env.DB.prepare("DELETE FROM otp_products WHERE id = ?").bind(id).run();
    return json({ ok: true });
  }

  // Microsoft security codes received from the recovery Gmail (latest 50)
  if (route === "mailcodes" && method === "GET") {
    return json({ codes: await mailcodes.latest(env), keySet: !!env.MAIL_PUSH_KEY, recoveryEmails: mailcodes.recoveryEmails(env) });
  }

  // Orders blocked from the OTP page
  if (route === "otp/blocked" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT order_sn, note, created_at FROM otp_blocked ORDER BY created_at DESC LIMIT 500").all();
    return json({ blocked: results });
  }
  if (route === "otp/block" && method === "POST") {
    const body = await request.json();
    const orderId = cleanOrderId(body.orderId || "");
    if (orderId.length < 8) return json({ error: "Enter a valid Order ID." }, 400);
    return json({ ok: true, ...(await otp.blockOrder(env, orderId, String(body.note || "").trim().slice(0, 200))) });
  }
  if (route === "otp/unblock" && method === "POST") {
    const { orderId } = await request.json();
    await otp.unblockOrder(env, cleanOrderId(orderId || ""));
    return json({ ok: true });
  }

  // Latest rented numbers (optionally one order)
  if (route === "otp/rentals" && method === "GET") {
    const q = cleanOrderId(url.searchParams.get("q") || "");
    const { results } = await env.DB.prepare(
      `SELECT r.id, r.order_sn, r.unit, r.service, r.country, r.status, r.phone, r.code, r.old_codes, r.retry_since, r.cost, r.error, r.created_at,
         p.label, p.service_name, p.country_name,
         EXISTS (SELECT 1 FROM otp_blocked b WHERE b.order_sn = r.order_sn) AS blocked
       FROM otp_rentals r LEFT JOIN otp_products p ON p.id = r.product_id
       WHERE (? = '' OR r.order_sn LIKE ?) ORDER BY r.id DESC LIMIT 100`
    ).bind(q, `%${q}%`).all();
    return json({ rentals: results });
  }

  // ---- Account stock (passwords are never sent to the admin page)

  // Counts per item/variation
  if (route === "accounts/summary" && method === "GET") {
    // Deleted products (account_items.hidden = 1) are left out; each row carries its product's remark
    const { results } = await env.DB.prepare(
      `SELECT s.item_id, s.model_id, MAX(s.model_label) AS model_label, COALESCE(MAX(i.remark), '') AS remark,
         SUM(s.status = 'available') AS available, SUM(s.status = 'delivered') AS delivered, SUM(s.status = 'problem') AS problem
       FROM account_stock s LEFT JOIN account_items i ON i.item_id = s.item_id
       WHERE COALESCE(i.hidden, 0) = 0
       GROUP BY s.item_id, s.model_id ORDER BY s.item_id, s.model_id`
    ).all();
    return json({ items: results, lowStock: 5 });
  }

  // Your own note for a product (Item ID), shown in the stock table: { itemId, remark }
  if (route === "accounts/remark" && method === "POST") {
    const { itemId, remark } = await request.json();
    const [item] = cleanItemIds(itemId);
    if (!item) return json({ error: "Enter a valid Item ID." }, 400);
    await env.DB.prepare(
      `INSERT INTO account_items (item_id, remark, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(item_id) DO UPDATE SET remark = excluded.remark, updated_at = excluded.updated_at`
    ).bind(item, String(remark || "").trim().slice(0, 300)).run();
    return json({ ok: true });
  }

  // Delete a product from the stock table: removes its available + problem accounts and hides the row.
  // Delivered accounts are kept so those buyers can still open their link. Adding stock again shows it again.
  if (route === "accounts/delete-item" && method === "POST") {
    const [item] = cleanItemIds((await request.json()).itemId);
    if (!item) return json({ error: "Enter a valid Item ID." }, 400);
    const [removed] = await env.DB.batch([
      env.DB.prepare("DELETE FROM account_stock WHERE item_id = ? AND status IN ('available', 'problem')").bind(item),
      env.DB.prepare(
        `INSERT INTO account_items (item_id, hidden, updated_at) VALUES (?, 1, datetime('now'))
         ON CONFLICT(item_id) DO UPDATE SET hidden = 1, updated_at = excluded.updated_at`
      ).bind(item),
    ]);
    const { kept } = await env.DB.prepare(
      "SELECT COUNT(*) AS kept FROM account_stock WHERE item_id = ? AND status = 'delivered'"
    ).bind(item).first();
    return json({ ok: true, deleted: removed.meta.changes || 0, keptDelivered: kept });
  }

  // Latest accounts of one status (optionally one order)
  if (route === "accounts" && method === "GET") {
    const status = ["available", "delivered", "problem"].includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "delivered";
    const q = cleanOrderId(url.searchParams.get("q") || "");
    const { results } = await env.DB.prepare(
      `SELECT id, item_id, model_id, model_label, email, status, order_sn, delivered_at, created_at FROM account_stock
       WHERE status = ? AND (? = '' OR order_sn LIKE ?) ORDER BY COALESCE(delivered_at, created_at) DESC, id DESC LIMIT 100`
    ).bind(status, q, `%${q}%`).all();
    return json({ accounts: results });
  }

  // Stock database: every account of one product (or all), any status, with its remark. Never passwords.
  // ?item=&model= ("" = any, "*" = the "all variations" stock) &status= ("" = any) &q= (email / order / remark) &offset=
  if (route === "accounts/db" && method === "GET") {
    const p = url.searchParams;
    const [item = ""] = cleanItemIds(p.get("item"));
    const model = p.get("model") === "*" ? "*" : /^\d{1,20}$/.test(p.get("model") || "") ? p.get("model") : "";
    const status = ["available", "delivered", "problem"].includes(p.get("status")) ? p.get("status") : "";
    const q = String(p.get("q") || "").trim().slice(0, 100);
    const offset = Math.max(parseInt(p.get("offset"), 10) || 0, 0);
    const where = `WHERE (?1 = '' OR item_id = ?1)
        AND (?2 = '' OR (?2 = '*' AND model_id IS NULL) OR model_id = ?2)
        AND (?3 = '' OR status = ?3)
        AND (?4 = '' OR email LIKE ?5 OR order_sn LIKE ?5 OR remark LIKE ?5)`;
    const args = [item, model, status, q, `%${q}%`];
    const [{ results }, count, products] = await Promise.all([
      env.DB.prepare(
        `SELECT id, item_id, model_id, model_label, email, status, order_sn, delivered_at, created_at, remark
         FROM account_stock ${where} ORDER BY item_id, id DESC LIMIT 200 OFFSET ?6`
      ).bind(...args, offset).all(),
      env.DB.prepare(`SELECT COUNT(*) AS total FROM account_stock ${where}`).bind(...args).first(),
      env.DB.prepare(
        `SELECT s.item_id, s.model_id, MAX(s.model_label) AS model_label, COALESCE(MAX(i.remark), '') AS item_remark, COUNT(*) AS n
         FROM account_stock s LEFT JOIN account_items i ON i.item_id = s.item_id
         GROUP BY s.item_id, s.model_id ORDER BY s.item_id, s.model_id`
      ).all(),
    ]);
    return json({ accounts: results, total: count.total, products: products.results });
  }

  // Remark on one or more accounts: { ids: [1, 2, 3], remark } ("" = remove)
  if (route === "accounts/notes" && method === "POST") {
    const body = await request.json();
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) return json({ error: "Choose at least one account." }, 400);
    if (ids.length > 500) return json({ error: "At most 500 accounts at a time." }, 400);
    const remark = String(body.remark || "").trim().slice(0, 300);
    let updated = 0;
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const res = await env.DB.prepare(`UPDATE account_stock SET remark = ? WHERE id IN (${chunk.map(() => "?").join(",")})`)
        .bind(remark, ...chunk).run();
      updated += res.meta.changes || 0;
    }
    return json({ ok: true, updated });
  }

  // Bulk add: { itemId, modelId?, modelLabel?, lines: "email:password\n...", remark? (put on every new account) }
  if (route === "accounts/add" && method === "POST") {
    if (!env.ACCOUNTS_ENC_KEY) return json({ error: "Set the ACCOUNTS_ENC_KEY secret first (see README)." }, 400);
    const body = await request.json();
    const [itemId] = cleanItemIds(body.itemId);
    if (!itemId) return json({ error: "Enter a valid Shopee Item ID." }, 400);
    const modelId = /^\d{1,20}$/.test(String(body.modelId || "")) ? String(body.modelId) : null;
    const label = modelId ? String(body.modelLabel || `Model ${modelId}`).slice(0, 100) : "";
    const { good, invalid } = accounts.parseStockLines(body.lines);
    if (!good.length) return json({ error: "Paste at least one line like email:password." }, 400);
    if (good.length > 500) return json({ error: "Add at most 500 accounts at a time." }, 400);
    const remark = String(body.remark || "").trim().slice(0, 300);
    let added = 0;
    for (let i = 0; i < good.length; i += 50) {
      const chunk = good.slice(i, i + 50);
      const stmts = [];
      for (const a of chunk) {
        stmts.push(env.DB.prepare(
          "INSERT OR IGNORE INTO account_stock (item_id, model_id, model_label, email, password_encrypted, remark) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(itemId, modelId, label, a.email, await accounts.encryptPassword(env, a.password), remark));
      }
      const res = await env.DB.batch(stmts);
      added += res.reduce((n, r) => n + (r.meta.changes || 0), 0);
    }
    // A product you deleted earlier shows again once it has new stock
    if (added) await env.DB.prepare("UPDATE account_items SET hidden = 0 WHERE item_id = ?").bind(itemId).run();
    const chats = added ? await sendWaitingChats(env, itemId) : { sent: 0, failed: 0 };
    return json({ ok: true, added, duplicates: good.length - added, invalid, chatsSent: chats.sent, chatsFailed: chats.failed });
  }

  // Show ONE password on the admin page when you click "Show" (never logged; the list itself stays hidden)
  if (route === "accounts/reveal" && method === "POST") {
    const { id } = await request.json();
    const row = await env.DB.prepare("SELECT password_encrypted FROM account_stock WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "Account not found." }, 404);
    return json({ password: await accounts.decryptPassword(env, row.password_encrypted) });
  }

  // Change an account's email/name and/or password: { id, email, password } — empty password = keep the old one.
  // Works for delivered accounts too (the buyer sees the new details next time they open their link).
  // Optional { modelId, modelLabel }: move an AVAILABLE account to another variation ("" = all variations).
  if (route === "accounts/edit" && method === "POST") {
    const body = await request.json();
    const { id, email, password } = body;
    const newEmail = String(email || "").trim();
    const newPassword = String(password || "");
    if (!newEmail || newEmail.length > 200) return json({ error: "Enter the email / login name." }, 400);
    if (newPassword.length > 200) return json({ error: "Password is too long." }, 400);
    if (newPassword && !env.ACCOUNTS_ENC_KEY) return json({ error: "Set the ACCOUNTS_ENC_KEY secret first (see README)." }, 400);
    const row = await env.DB.prepare("SELECT item_id, model_id, status FROM account_stock WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "Account not found." }, 404);
    if ("modelId" in body) {
      const modelId = /^\d{1,20}$/.test(String(body.modelId || "")) ? String(body.modelId) : null;
      if (modelId !== row.model_id) {
        if (row.status !== "available") return json({ error: "Only available accounts can move to another variation." }, 400);
        const label = modelId ? String(body.modelLabel || `Model ${modelId}`).slice(0, 100) : "";
        await env.DB.prepare("UPDATE account_stock SET model_id = ?, model_label = ? WHERE id = ?").bind(modelId, label, id).run();
      }
    }
    const clash = await env.DB.prepare("SELECT id FROM account_stock WHERE item_id = ? AND lower(email) = lower(?) AND id != ?")
      .bind(row.item_id, newEmail, id).first();
    if (clash) return json({ error: "Another account of this item already uses that email." }, 400);
    if (newPassword) {
      await env.DB.prepare("UPDATE account_stock SET email = ?, password_encrypted = ? WHERE id = ?")
        .bind(newEmail, await accounts.encryptPassword(env, newPassword), id).run();
    } else {
      await env.DB.prepare("UPDATE account_stock SET email = ? WHERE id = ?").bind(newEmail, id).run();
    }
    return json({ ok: true, passwordChanged: !!newPassword });
  }

  // Move AVAILABLE accounts of one stock row (item + variation) to another Item ID / variation.
  // { fromItemId, fromModelId ("" = all variations), toItemId, toModelId ("" = all), toModelLabel, count? }
  // count = how many to move (oldest first); empty = all. Accounts already given to buyers stay.
  // A login that the target item already has is skipped.
  if (route === "accounts/move" && method === "POST") {
    const body = await request.json();
    const [fromItem] = cleanItemIds(body.fromItemId);
    const [toItem] = cleanItemIds(body.toItemId);
    if (!fromItem || !toItem) return json({ error: "Enter a valid Item ID." }, 400);
    const fromModel = /^\d{1,20}$/.test(String(body.fromModelId || "")) ? String(body.fromModelId) : null;
    const toModel = /^\d{1,20}$/.test(String(body.toModelId || "")) ? String(body.toModelId) : null;
    if (fromItem === toItem && fromModel === toModel) return json({ error: "That is the same item and variation." }, 400);
    const label = toModel ? String(body.toModelLabel || `Model ${toModel}`).slice(0, 100) : "";
    const { n: total } = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM account_stock WHERE status = 'available' AND item_id = ? AND model_id IS ?"
    ).bind(fromItem, fromModel).first();
    if (!total) return json({ error: "No available accounts to move." }, 400);
    let count = total;
    if (body.count !== undefined && body.count !== null && String(body.count).trim() !== "") {
      count = parseInt(body.count, 10);
      if (!Number.isInteger(count) || count < 1) return json({ error: "Enter how many to move (1 or more)." }, 400);
      if (count > total) return json({ error: `Only ${total} available account(s) can be moved.` }, 400);
    }
    // The oldest `count` accounts of the row. OR IGNORE: skip accounts whose login already exists on the target item.
    const res = await env.DB.prepare(
      `UPDATE OR IGNORE account_stock SET item_id = ?, model_id = ?, model_label = ?
       WHERE id IN (SELECT id FROM account_stock WHERE status = 'available' AND item_id = ? AND model_id IS ? ORDER BY id LIMIT ?)`
    ).bind(toItem, toModel, label, fromItem, fromModel, count).run();
    const moved = res.meta.changes || 0;
    if (moved) await env.DB.prepare("UPDATE account_items SET hidden = 0 WHERE item_id = ?").bind(toItem).run();
    const chats = moved ? await sendWaitingChats(env, toItem) : { sent: 0, failed: 0 };
    return json({ ok: true, moved, skipped: count - moved, left: total - moved, chatsSent: chats.sent, chatsFailed: chats.failed });
  }

  // Rename how a variation is shown on the admin page: { itemId, modelId, label } (Shopee is not changed)
  if (route === "accounts/rename-variation" && method === "POST") {
    const { itemId, modelId, label } = await request.json();
    const name = String(label || "").trim().slice(0, 100);
    if (!name) return json({ error: "Enter a name for the variation." }, 400);
    const res = await env.DB.prepare("UPDATE account_stock SET model_label = ? WHERE item_id = ? AND model_id = ?")
      .bind(name, String(itemId), String(modelId)).run();
    return res.meta.changes ? json({ ok: true, updated: res.meta.changes }) : json({ error: "Variation not found." }, 404);
  }

  // Remove an account that hasn't been given to anyone (e.g. typed wrong)
  if (route === "accounts/delete" && method === "POST") {
    const { id } = await request.json();
    const res = await env.DB.prepare("DELETE FROM account_stock WHERE id = ? AND status = 'available'").bind(id).run();
    return res.meta.changes ? json({ ok: true }) : json({ error: "Only available accounts can be deleted." }, 400);
  }

  // Give the order a new account; the old one is marked 'problem'
  if (route === "accounts/replace" && method === "POST") {
    const { id } = await request.json();
    const result = await accounts.replaceAccount(env, id);
    return result.error ? json(result, 400) : json(result);
  }

  // Delete a note
  if (route === "notes/delete" && method === "POST") {
    const { id } = await request.json();
    const note = await env.DB.prepare("SELECT file_key FROM notes WHERE id = ?").bind(id).first();
    if (note) {
      await env.NOTES.delete(note.file_key);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM download_tokens WHERE note_id = ?").bind(id),
        env.DB.prepare("DELETE FROM notes WHERE id = ?").bind(id),
      ]);
    }
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}

// ---------------------------------------------------------------- helpers

function cleanOrderId(v) {
  return String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// "12345678901, 10987654321" -> ["12345678901", "10987654321"]
function cleanItemIds(v) {
  return [...new Set(String(v || "").split(/[^0-9]+/).filter((s) => s.length >= 5 && s.length <= 20))];
}

// Ticked variations [{ item, model, name }] (array or JSON text) -> stored model_ids + labels.
// Only keeps variations of items that are in the note's Item IDs.
function cleanVariations(raw, items) {
  let list = raw;
  if (typeof raw === "string") {
    try { list = JSON.parse(raw || "[]"); } catch { list = []; }
  }
  const labels = {};
  for (const v of Array.isArray(list) ? list : []) {
    const item = String(v?.item || ""), model = String(v?.model || "");
    if (!items.includes(item) || !/^\d{1,20}$/.test(model)) continue;
    labels[`${item}:${model}`] = String(v.name || `Model ${model}`).slice(0, 100);
  }
  return { modelIds: toIdList(Object.keys(labels)), labels: JSON.stringify(labels) };
}

// Stored as ",id1,id2," so each ID can be matched exactly
function toIdList(ids) {
  const unique = [...new Set(ids)];
  return unique.length ? `,${unique.join(",")},` : "";
}

function idList(stored) {
  return String(stored || "").split(",").filter(Boolean);
}

async function checkTurnstile(token, request, env) {
  if (!token || !env.TURNSTILE_SECRET) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.append("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const data = await res.json();
  return data.success === true;
}

async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  // Compare hashes in constant time so the password can't be guessed by timing
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(env.ADMIN_PASSWORD)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function text(msg, status = 200) {
  return new Response(msg, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
