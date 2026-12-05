// OTP numbers from HeroSMS (https://hero-sms.com): a buyer of an OTP item gets one phone number per
// quantity bought, and the OTP page (/otp) shows the SMS code when it arrives.
// Rules: a NEW number only while no code ever arrived (the old one is cancelled/expired, up to OTP_MAX_TRIES).
// Once a code arrived the number is theirs for good: they can only ask for another code on the same
// number ("Get a new code"), while the number is still active.
//
// HeroSMS uses the SMS-Activate style API: GET {host}/stubs/handler_api.php?action=...&api_key=...
// The key is the Worker secret HEROSMS_API_KEY (never logged). Answers are plain text
// ("STATUS_OK:123456", "NO_NUMBERS") or JSON.

const DEFAULT_HOST = "https://hero-sms.com";

// Most numbers per order line, so one order can't spend the whole balance by mistake
const MAX_PER_LINE = 5;
// HeroSMS refuses to cancel a number in its first 2 minutes (EARLY_CANCEL_DENIED)
// (+20 s: our clock starts when the row is claimed, a few seconds before HeroSMS hands out the number)
const CANCEL_AFTER_MS = 2 * 60 * 1000 + 20 * 1000;
// Ask HeroSMS for a waiting number's status at most this often (the page asks every few seconds)
const CHECK_EVERY_MS = 4000;
// A number still "renting" after this long was never saved (the request stopped): give the try back
const STUCK_MS = 2 * 60 * 1000;
// The buyer's OTP page link works this long after they enter their Order ID
const ACCESS_MS = 24 * 3600 * 1000;

// ---------------------------------------------------------------- HeroSMS API

const MESSAGES = {
  NO_KEY: "Set the HEROSMS_API_KEY secret first (see README)",
  BAD_KEY: "The HeroSMS API key is wrong",
  NO_BALANCE: "The HeroSMS balance is too low",
  NO_NUMBERS: "HeroSMS has no numbers for this service and country right now",
  BAD_SERVICE: "HeroSMS doesn't know this service code",
  WRONG_MAX_PRICE: "The max price is below HeroSMS's minimum price",
  BANNED: "The HeroSMS account is banned",
  CHANNELS_LIMIT: "Too many numbers rented at once on HeroSMS",
  EARLY_CANCEL_DENIED: "HeroSMS doesn't allow cancelling in the first 2 minutes",
  NO_ACTIVATION: "HeroSMS doesn't know this number any more",
};

export class HeroError extends Error {
  constructor(code, detail) {
    super(MESSAGES[code] || detail || code);
    this.code = code;
  }
}

async function call(env, action, params = {}) {
  if (!env.HEROSMS_API_KEY) throw new HeroError("NO_KEY");
  const url = new URL("/stubs/handler_api.php", env.HEROSMS_HOST || DEFAULT_HOST);
  url.searchParams.set("action", action);
  url.searchParams.set("api_key", env.HEROSMS_API_KEY);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, { headers: { Accept: "application/json, text/plain" } });
  const body = (await res.text()).trim();
  let data = null;
  if (/^[{[]/.test(body)) {
    try { data = JSON.parse(body); } catch {}
  }
  // Some errors come as JSON: {"title":"BAD_KEY","details":"..."} or {"status":"false","msg":"..."}
  if (data && !Array.isArray(data) && (data.title || data.status === "false")) {
    throw new HeroError(String(data.title || "BAD_REQUEST").toUpperCase(), data.details || data.msg);
  }
  if (!res.ok && !data) throw new HeroError(body.split(":")[0] || `HTTP_${res.status}`, `HeroSMS error ${res.status}`);
  return data ?? body;
}

// Plain-text answer -> [code, value], e.g. "STATUS_OK:123456" -> ["STATUS_OK", "123456"]
function splitAnswer(answer) {
  const text = String(answer);
  const at = text.indexOf(":");
  return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at + 1)];
}

export async function getBalance(env) {
  const [code, value] = splitAnswer(await call(env, "getBalance"));
  if (code !== "ACCESS_BALANCE") throw new HeroError(code);
  return Number(value);
}

// [{ id, name }] of the countries HeroSMS shows
export async function getCountries(env) {
  const data = await call(env, "getCountries");
  if (typeof data !== "object") throw new HeroError(splitAnswer(data)[0]);
  return Object.values(data)
    .filter((c) => c && c.visible !== 0)
    .map((c) => ({ id: Number(c.id), name: String(c.eng || c.rus || c.id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// [{ code, name }]
export async function getServices(env) {
  const data = await call(env, "getServicesList", { lang: "en" });
  if (typeof data !== "object") throw new HeroError(splitAnswer(data)[0]);
  return (data.services || []).map((s) => ({ code: String(s.code), name: String(s.name || s.code) }));
}

// The price offers HeroSMS has right now for one service + country, cheapest first: [{ price, count }].
// From getTopCountriesByService (freePrice=true): each country's entry has a price -> count map
// (physicalPriceMap / freePriceMap) plus its default price. [] if HeroSMS doesn't give them.
export async function getOffers(env, service, country) {
  let data;
  try {
    data = await call(env, "getTopCountriesByService", { service, freePrice: "true" });
  } catch {
    return [];
  }
  if (!data || typeof data !== "object") return [];
  const entry = Object.values(data).find((e) => e && Number(e.country) === Number(country));
  if (!entry) return [];
  const counts = new Map();
  const add = (price, count) => {
    const p = Number(price), n = Number(count);
    if (p > 0 && n > 0) counts.set(p, Math.max(counts.get(p) || 0, n));
  };
  for (const map of [entry.physicalPriceMap, entry.freePriceMap, entry.priceMap]) {
    for (const [price, count] of Object.entries(map && typeof map === "object" ? map : {})) add(price, count);
  }
  add(entry.price, entry.count);
  return [...counts].map(([price, count]) => ({ price, count })).sort((a, b) => a.price - b.price);
}

// Current price and how many numbers are free: { cost, count }, or null if HeroSMS has none
export async function getPrice(env, service, country) {
  const data = await call(env, "getPrices", { service, country });
  // { "<country>": { "<service>": { cost, count } } }
  const entry = data?.[country]?.[service] ?? data?.[String(country)]?.[service];
  return entry ? { cost: Number(entry.cost), count: Number(entry.count) } : null;
}

// ---------------------------------------------------------------- which items are OTP items

export async function loadProducts(env) {
  const { results } = await env.DB.prepare("SELECT * FROM otp_products ORDER BY item_id, model_id").all();
  return results;
}

// The product setting for a bought line: its variation first, then "all variations" of the item.
// line.model is null for orders saved before variation support: any setting of the item counts.
function productFor(products, line) {
  const ofItem = products.filter((p) => p.item_id === line.item);
  if (line.model === null) return ofItem.find((p) => p.model_id === "") || ofItem[0] || null;
  return ofItem.find((p) => p.model_id === line.model) || ofItem.find((p) => p.model_id === "") || null;
}

export const isOtpLine = (products, line) => productFor(products, line) !== null;

// One unit per number the buyer gets: [{ unit: "item:model#1", product }]
export function orderUnits(products, lines) {
  const units = [];
  for (const line of lines) {
    const product = productFor(products, line);
    if (!product) continue;
    const qty = Math.min(Math.max(parseInt(line.qty, 10) || 1, 1), MAX_PER_LINE);
    for (let n = 1; n <= qty; n++) units.push({ unit: `${line.item}:${line.model ?? "0"}#${n}`, product });
  }
  return units;
}

// ---------------------------------------------------------------- buyer page access

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// After the Order ID + security check passed: a token for the page's later requests (no new check each time)
export async function createAccess(env, orderSn) {
  const token = randomToken();
  await env.DB.prepare("INSERT INTO otp_access (token, order_sn, expires_at) VALUES (?, ?, ?)")
    .bind(token, orderSn, Date.now() + ACCESS_MS).run();
  return token;
}

// The order a page token belongs to, or null (unknown / expired)
export async function orderForToken(env, token) {
  if (!/^[a-f0-9]{48}$/.test(String(token || ""))) return null;
  const row = await env.DB.prepare("SELECT order_sn FROM otp_access WHERE token = ? AND expires_at > ?")
    .bind(token, Date.now()).first();
  return row ? row.order_sn : null;
}

export async function cleanup(env) {
  await env.DB.prepare("DELETE FROM otp_access WHERE expires_at < ?").bind(Date.now()).run();
}

// ---------------------------------------------------------------- renting numbers

const msSince = (sqlTime) => Date.now() - Date.parse(String(sqlTime).replace(" ", "T") + "Z");

// Bring one rental up to date with HeroSMS. Returns the row as it is now.
async function refresh(env, r) {
  const now = Date.now();
  if (r.status === "renting" && msSince(r.created_at) > STUCK_MS) {
    await env.DB.prepare("UPDATE otp_rentals SET status = 'failed', error = 'Stopped while renting' WHERE id = ? AND status = 'renting'")
      .bind(r.id).run();
    return { ...r, status: "failed" };
  }
  if (r.status === "received" && r.retry_since) return refreshRetry(env, r);
  if (r.status !== "waiting" || now - (r.checked_at || 0) < CHECK_EVERY_MS) return r;

  let code = "", value = "";
  try {
    [code, value] = splitAnswer(await call(env, "getStatus", { id: r.activation_id }));
  } catch (err) {
    code = err.code || "";
  }
  // STATUS_WAIT_RETRY:<code> = a code came and HeroSMS waits for another one: the buyer can use it
  if ((code === "STATUS_OK" || code === "STATUS_WAIT_RETRY") && value) {
    await env.DB.prepare(
      "UPDATE otp_rentals SET status = 'received', code = ?, checked_at = ?, received_at = datetime('now') WHERE id = ? AND status = 'waiting'"
    ).bind(value.slice(0, 100), now, r.id).run();
    return { ...r, status: "received", code: value.slice(0, 100) };
  }
  if (code === "STATUS_CANCEL" || code === "NO_ACTIVATION" || now > r.expires_at) {
    // No code in time: cancel so HeroSMS refunds the number (it also refunds by itself when it expires)
    if (code !== "STATUS_CANCEL" && code !== "NO_ACTIVATION") {
      try { await call(env, "setStatus", { id: r.activation_id, status: 8 }); } catch {}
    }
    await env.DB.prepare("UPDATE otp_rentals SET status = 'expired', checked_at = ? WHERE id = ? AND status = 'waiting'")
      .bind(now, r.id).run();
    return { ...r, status: "expired" };
  }
  await env.DB.prepare("UPDATE otp_rentals SET checked_at = ? WHERE id = ?").bind(now, r.id).run();
  return r;
}

// A received number waiting for ANOTHER code. HeroSMS answers STATUS_WAIT_RETRY:<last code> until the next SMS,
// then STATUS_OK:<new code>. Only a code different from the last one counts as new.
async function refreshRetry(env, r) {
  const now = Date.now();
  if (now - (r.checked_at || 0) < CHECK_EVERY_MS) return r;
  let code = "", value = "";
  try {
    [code, value] = splitAnswer(await call(env, "getStatus", { id: r.activation_id }));
  } catch (err) {
    code = err.code || "";
  }
  value = value.slice(0, 100);
  if (code === "STATUS_OK" && value && value !== r.code) {
    await env.DB.prepare(
      `UPDATE otp_rentals SET code = ?, old_codes = old_codes || ? || ',', retry_since = NULL, checked_at = ?,
         received_at = datetime('now') WHERE id = ? AND retry_since IS NOT NULL`
    ).bind(value, r.code || "", now, r.id).run();
    return { ...r, code: value, old_codes: `${r.old_codes || ""}${r.code || ""},`, retry_since: null };
  }
  // The number ended: stop waiting (the codes it already got stay)
  if (code === "STATUS_CANCEL" || code === "NO_ACTIVATION" || now > r.expires_at) {
    await env.DB.prepare("UPDATE otp_rentals SET retry_since = NULL, checked_at = ? WHERE id = ?").bind(now, r.id).run();
    return { ...r, retry_since: null };
  }
  await env.DB.prepare("UPDATE otp_rentals SET checked_at = ? WHERE id = ?").bind(now, r.id).run();
  return r;
}

// What the buyer page shows for each unit:
// { unit, name, status: new | renting | waiting | received | used_up, phone, code, expiresInSec, cancelInSec, triesLeft,
//   waitingAgain (received + waiting for another code), canAskAgain (received + number still active) }
export async function unitStates(env, orderSn, units, maxTries) {
  const { results } = await env.DB.prepare("SELECT * FROM otp_rentals WHERE order_sn = ? ORDER BY id").bind(orderSn).all();
  const out = [];
  for (const u of units) {
    const rows = [];
    for (const r of results.filter((x) => x.unit === u.unit)) rows.push(await refresh(env, r));
    const current = rows.find((r) => ["renting", "waiting", "received"].includes(r.status));
    const triesLeft = Math.max(maxTries - rows.filter((r) => ["cancelled", "expired"].includes(r.status)).length, 0);
    const state = {
      unit: u.unit,
      name: u.product.label || u.product.service_name || u.product.service,
      status: current ? current.status : triesLeft > 0 ? "new" : "used_up",
      triesLeft,
    };
    if (current && current.status !== "renting") {
      state.phone = current.phone;
      state.code = current.code || "";
      state.expiresInSec = Math.max(Math.round((current.expires_at - Date.now()) / 1000), 0);
      state.cancelInSec = Math.max(Math.round((CANCEL_AFTER_MS - msSince(current.created_at)) / 1000), 0);
    }
    if (current && current.status === "received") {
      state.waitingAgain = !!current.retry_since;
      state.canAskAgain = !current.retry_since && state.expiresInSec > 0;
    }
    out.push(state);
  }
  return out;
}

// Rent a number for one unit. Safe when the buyer double-clicks or has two tabs open: the row is claimed
// first (one active number per unit, see the unique index), and only then is HeroSMS asked (and paid).
// A unit whose number got a code is never given another number (its row stays "received").
export async function rentNumber(env, orderSn, u, maxTries, minutes) {
  const p = u.product;
  const claim = await env.DB.prepare(
    `INSERT INTO otp_rentals (order_sn, unit, product_id, service, country, status)
     SELECT ?1, ?2, ?3, ?4, ?5, 'renting'
     WHERE (SELECT COUNT(*) FROM otp_rentals WHERE order_sn = ?1 AND unit = ?2 AND status IN ('cancelled', 'expired')) < ?6
     ON CONFLICT DO NOTHING RETURNING id`
  ).bind(orderSn, u.unit, p.id, p.service, p.country, maxTries).first();
  if (!claim) return { error: "This number was already requested, or no tries are left." };

  let data;
  try {
    data = await rentCheapest(env, p);
  } catch (err) {
    await env.DB.prepare("UPDATE otp_rentals SET status = 'failed', error = ? WHERE id = ?")
      .bind(String(err.message).slice(0, 300), claim.id).run();
    console.error(`OTP ${orderSn}: ${err.message}`);
    return {
      error: err.code === "NO_NUMBERS"
        ? "No numbers are available right now. Please try again in a few minutes."
        : "Can't get a number right now. Please message us on Shopee chat.",
    };
  }
  const phone = String(data.phoneNumber || "");
  await env.DB.prepare(
    "UPDATE otp_rentals SET status = 'waiting', activation_id = ?, phone = ?, cost = ?, expires_at = ?, checked_at = ? WHERE id = ?"
  ).bind(String(data.activationId), phone.startsWith("+") ? phone : `+${phone}`, Number(data.activationCost) || null,
    Date.now() + minutes * 60 * 1000, Date.now(), claim.id).run();
  return { ok: true };
}

// Most price offers tried for one number (each try is one HeroSMS call)
const MAX_OFFER_TRIES = 5;

// Rent at the CHEAPEST price HeroSMS offers, never above the product's max price.
// Offers are tried cheapest first (maxPrice + fixedPrice = only that price); the next one only when the
// cheaper one has no numbers left. If HeroSMS gives no offer list, it rents with the max price (or any price).
async function rentCheapest(env, p) {
  const cap = p.max_price > 0 ? p.max_price : Infinity;
  const offers = (await getOffers(env, p.service, p.country)).filter((o) => o.price <= cap).slice(0, MAX_OFFER_TRIES);
  // The activation (object), or HeroSMS's answer text when it rented nothing (e.g. "NO_NUMBERS")
  const rent = (maxPrice, fixed) =>
    call(env, "getNumberV2", { service: p.service, country: p.country, maxPrice, fixedPrice: fixed ? "true" : "" })
      .catch((err) => { if (err instanceof HeroError) return err.code; throw err; });

  let last = new HeroError("NO_NUMBERS");
  for (const offer of offers) {
    const data = await rent(offer.price, true);
    if (typeof data === "object" && data.activationId) return data;
    const [code] = splitAnswer(data);
    last = new HeroError(code);
    if (code !== "NO_NUMBERS" && code !== "WRONG_MAX_PRICE") throw last; // e.g. no balance: other offers won't help
  }
  if (offers.length) throw last;

  // No offer list: rent with the max price. WRONG_MAX_PRICE:<minimum> -> retry once at the minimum if it fits the cap.
  let data = await rent(Number.isFinite(cap) ? cap : "", false);
  let [code, value] = typeof data === "object" ? ["", ""] : splitAnswer(data);
  if (code === "WRONG_MAX_PRICE" && Number(value) > 0 && Number(value) <= cap) {
    data = await rent(Number(value), false);
    [code] = typeof data === "object" ? [""] : splitAnswer(data);
  }
  if (typeof data === "object" && data.activationId) return data;
  throw new HeroError(code || "NO_NUMBERS");
}

// Buyer: "Get a new code" on a number that already got one (e.g. the app's "resend code").
// Same number, no new rental: HeroSMS is told to wait for the next SMS (setStatus 3).
export async function askAnotherCode(env, orderSn, unit) {
  const r = await env.DB.prepare("SELECT * FROM otp_rentals WHERE order_sn = ? AND unit = ? AND status = 'received'")
    .bind(orderSn, unit).first();
  if (!r) return { error: "This number has no code yet." };
  if (r.retry_since) return { error: "Already waiting for a new code." };
  if (!r.activation_id || Date.now() > r.expires_at) return { error: "This number has ended, so it can't get another code." };
  try {
    const [code] = splitAnswer(await call(env, "setStatus", { id: r.activation_id, status: 3 }));
    if (code !== "ACCESS_RETRY_GET") throw new HeroError(code);
  } catch (err) {
    console.error(`OTP ${orderSn}: another code: ${err.message}`);
    return { error: "Couldn't ask for a new code on this number. Please try again, or message us on Shopee chat." };
  }
  await env.DB.prepare("UPDATE otp_rentals SET retry_since = ?, checked_at = ? WHERE id = ? AND retry_since IS NULL")
    .bind(Date.now(), Date.now(), r.id).run();
  return { ok: true };
}

// ---- Blocked orders (seller's choice): the OTP page refuses them completely

export async function isBlocked(env, orderSn) {
  return !!(await env.DB.prepare("SELECT 1 FROM otp_blocked WHERE order_sn = ?").bind(orderSn).first());
}

// Block an order. Numbers still waiting for a code are cancelled so HeroSMS refunds them
// (one rented less than 2 minutes ago can't be cancelled yet; HeroSMS refunds it when it runs out).
export async function blockOrder(env, orderSn, note) {
  await env.DB.prepare(
    "INSERT INTO otp_blocked (order_sn, note) VALUES (?, ?) ON CONFLICT (order_sn) DO UPDATE SET note = excluded.note"
  ).bind(orderSn, note).run();
  const { results } = await env.DB.prepare("SELECT * FROM otp_rentals WHERE order_sn = ? AND status = 'waiting'").bind(orderSn).all();
  let cancelled = 0;
  for (const r of results) {
    if (!r.activation_id || msSince(r.created_at) < CANCEL_AFTER_MS) continue;
    try {
      const [code] = splitAnswer(await call(env, "setStatus", { id: r.activation_id, status: 8 }));
      if (code !== "ACCESS_CANCEL") continue;
      await env.DB.prepare("UPDATE otp_rentals SET status = 'cancelled', error = 'Order blocked' WHERE id = ? AND status = 'waiting'").bind(r.id).run();
      cancelled++;
    } catch (err) {
      console.error(`OTP ${orderSn}: cancel on block: ${err.message}`);
    }
  }
  return { cancelled, waiting: results.length - cancelled };
}

export async function unblockOrder(env, orderSn) {
  await env.DB.prepare("DELETE FROM otp_blocked WHERE order_sn = ?").bind(orderSn).run();
}

// Buyer: "this number doesn't work" (no code yet) -> cancel it (refund), so they can get another one
export async function cancelNumber(env, orderSn, unit) {
  const r = await env.DB.prepare("SELECT * FROM otp_rentals WHERE order_sn = ? AND unit = ? AND status = 'waiting'")
    .bind(orderSn, unit).first();
  if (!r) return { error: "There is no number waiting for a code." };
  if (msSince(r.created_at) < CANCEL_AFTER_MS) return { error: "You can cancel 2 minutes after getting the number." };
  try {
    const [code] = splitAnswer(await call(env, "setStatus", { id: r.activation_id, status: 8 }));
    if (code !== "ACCESS_CANCEL") throw new HeroError(code);
  } catch (err) {
    // A code may have arrived just now: the next refresh shows it
    await env.DB.prepare("UPDATE otp_rentals SET checked_at = 0 WHERE id = ?").bind(r.id).run();
    return { error: err.code === "EARLY_CANCEL_DENIED" ? "Please wait a little longer before cancelling." : "Couldn't cancel this number. Please try again." };
  }
  await env.DB.prepare("UPDATE otp_rentals SET status = 'cancelled' WHERE id = ? AND status = 'waiting'").bind(r.id).run();
  return { ok: true };
}
