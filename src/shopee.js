// Shopee Open Platform v2 client (signing, tokens, and the few APIs we use).
// Docs: https://open.shopee.com  (Getting Started → API calls / Authorization / Push Mechanism)
//
// Secrets: SHOPEE_PARTNER_KEY is a Worker secret. Tokens live in D1 only and are never logged.

const AUTH_URL = "https://open.shopee.com/auth";
const DEFAULT_HOST = "https://partner.shopeemobile.com";

// Refresh the access token when less than this is left (it lasts 4 hours)
const REFRESH_MARGIN_MS = 60 * 60 * 1000;

// ---------------------------------------------------------------- signing

const keyCache = new Map();

async function hmacHex(secret, message) {
  let key = keyCache.get(secret);
  if (!key) {
    key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    keyCache.set(secret, key);
  }
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Push requests: Authorization header = HMAC-SHA256(key, url + "|" + raw body), hex.
// The docs only say "partner key", while the console also shows a "Live Push Partner Key",
// so accept either secret (SHOPEE_PUSH_KEY first). urls = the callback URL as Shopee may have it.
// Returns which key matched ("push" / "partner"), or "" if none did.
export async function verifyPush(urls, rawBody, authorization, env) {
  if (!authorization) return "";
  const given = new TextEncoder().encode(authorization.trim().toLowerCase());
  const keys = [["push", env.SHOPEE_PUSH_KEY], ["partner", env.SHOPEE_PARTNER_KEY]].filter(([, k]) => k);
  for (const [name, key] of keys) {
    for (const url of new Set(urls)) {
      const expected = new TextEncoder().encode(await hmacHex(key, `${url}|${rawBody}`));
      if (expected.byteLength === given.byteLength && crypto.subtle.timingSafeEqual(expected, given)) return name;
    }
  }
  return "";
}

// Only used after a push was rejected: tries likely signing variations and returns the NAME of the one
// that matches (e.g. "push key trimmed + http url"), so the logs show why — never a key or signature.
export async function diagnosePush(urls, rawBody, authorization, env) {
  const given = String(authorization || "").trim().toLowerCase();
  const hexBytes = (s) => (/^([0-9a-f]{2})+$/i.test(s) ? new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16))) : null);
  const keys = [];
  for (const [name, key] of [["push key", env.SHOPEE_PUSH_KEY], ["partner key", env.SHOPEE_PARTNER_KEY]]) {
    if (!key) continue;
    keys.push([name, key], [`${name} trimmed`, key.trim()]);
    const hex = hexBytes(key.trim().replace(/^shpk/i, ""));
    if (hex) keys.push([`${name} as hex bytes`, hex]);
  }
  const bases = [];
  for (const url of new Set([...urls, ...urls.map((u) => u.replace(/^https:/, "http:"))])) {
    bases.push([`${url}|body`, `${url}|${rawBody}`], [`${url}+body (no |)`, `${url}${rawBody}`]);
  }
  bases.push(["body only", rawBody]);
  for (const [keyName, key] of keys) {
    const cryptoKey = await crypto.subtle.importKey("raw", typeof key === "string" ? new TextEncoder().encode(key) : key,
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    for (const [baseName, base] of bases) {
      const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(base));
      const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
      if (hex === given) return `${keyName} + ${baseName}`;
    }
  }
  return "no variation matched";
}

function partnerId(env) {
  return Number(env.SHOPEE_PARTNER_ID);
}

function shopId(env) {
  return Number(env.SHOPEE_SHOP_ID);
}

// ---------------------------------------------------------------- low-level call

// kind "public": sign = partner_id + path + timestamp
// kind "shop":   sign = partner_id + path + timestamp + access_token + shop_id
async function call(env, kind, path, { query = {}, body, accessToken } = {}) {
  if (!env.SHOPEE_PARTNER_KEY) throw new Error("SHOPEE_PARTNER_KEY secret is not set");
  const pid = partnerId(env);
  const timestamp = Math.floor(Date.now() / 1000);
  let base = `${pid}${path}${timestamp}`;
  const params = new URLSearchParams({ partner_id: String(pid), timestamp: String(timestamp) });
  if (kind === "shop") {
    base += `${accessToken}${shopId(env)}`;
    params.set("access_token", accessToken);
    params.set("shop_id", String(shopId(env)));
  }
  params.set("sign", await hmacHex(env.SHOPEE_PARTNER_KEY, base));
  for (const [k, v] of Object.entries(query)) params.set(k, String(v));

  const res = await fetch(`${env.SHOPEE_HOST || DEFAULT_HOST}${path}?${params}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: `http_${res.status}`, message: "Response was not JSON" }));
  // Never put the URL in errors: it contains the access token
  if (data.error) throw new ShopeeError(path, data.error, data.message);
  return data;
}

export class ShopeeError extends Error {
  constructor(path, code, message) {
    super(`${path.replace("/api/v2/", "")}: ${code}${message ? ` — ${message}` : ""}`);
    this.code = code;
  }
}

// ---------------------------------------------------------------- authorization

// Step 1: link the seller opens to authorize the app (state stops fake callbacks)
export async function createAuthLink(env) {
  const state = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO shopee_auth_state (state, expires_at) VALUES (?, ?)")
    .bind(state, Date.now() + 15 * 60 * 1000).run();
  const params = new URLSearchParams({
    partner_id: String(partnerId(env)),
    auth_type: "seller",
    redirect_uri: `${env.SITE_URL}/shopee/callback`,
    response_type: "code",
    state,
  });
  return `${AUTH_URL}?${params}`;
}

// Step 2: Shopee redirects back with ?code&shop_id&state — swap the code for tokens
export async function handleCallback(url, env) {
  const code = url.searchParams.get("code") || "";
  const shop = url.searchParams.get("shop_id") || "";
  const state = url.searchParams.get("state") || "";

  const row = await env.DB.prepare("DELETE FROM shopee_auth_state WHERE state = ? RETURNING expires_at").bind(state).first();
  if (!row || row.expires_at < Date.now()) throw new Error("This connect link expired. Go back to the admin page and click Connect again.");
  if (shop !== String(env.SHOPEE_SHOP_ID)) throw new Error(`Wrong shop (${shop || "none"}). Log in with shop ${env.SHOPEE_SHOP_ID}.`);
  if (!code) throw new Error("Shopee did not send an authorization code.");

  const data = await call(env, "public", "/api/v2/auth/token/get", {
    body: { code, shop_id: shopId(env), partner_id: partnerId(env) },
  });
  await saveTokens(env, data);
  // A fresh authorization replaces the old one, so drop any "expires soon" warning
  await env.DB.prepare("UPDATE shopee_auth SET auth_expire_at = NULL WHERE shop_id = ?").bind(shopId(env)).run();
}

// Push code 12: { shop_expire_soon: [shop ids], expire_before: unix seconds, ... }
// (docs list data as object[], the sample shows one object — accept both)
export async function saveAuthExpiry(env, data) {
  for (const page of Array.isArray(data) ? data : [data]) {
    const shops = (page?.shop_expire_soon || []).map(String);
    if (!shops.includes(String(env.SHOPEE_SHOP_ID)) || !page.expire_before) continue;
    await env.DB.prepare("UPDATE shopee_auth SET auth_expire_at = ? WHERE shop_id = ?")
      .bind(page.expire_before * 1000, shopId(env)).run();
  }
}

async function saveTokens(env, data) {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO shopee_auth (shop_id, access_token, refresh_token, expires_at, refresh_expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(shop_id) DO UPDATE SET access_token = excluded.access_token, refresh_token = excluded.refresh_token,
       expires_at = excluded.expires_at, refresh_expires_at = excluded.refresh_expires_at, updated_at = excluded.updated_at`
  ).bind(shopId(env), data.access_token, data.refresh_token, now + (data.expire_in || 14400) * 1000, now + 30 * 86400 * 1000).run();
}

function loadTokens(env) {
  return env.DB.prepare("SELECT * FROM shopee_auth WHERE shop_id = ?").bind(shopId(env)).first();
}

// refresh_token works only once, and each refresh returns a new one that must be saved
async function refresh(env, row) {
  try {
    const data = await call(env, "public", "/api/v2/auth/access_token/get", {
      body: { refresh_token: row.refresh_token, shop_id: shopId(env), partner_id: partnerId(env) },
    });
    await saveTokens(env, data);
    return data.access_token;
  } catch (err) {
    // Another request may have refreshed at the same moment — use its new token
    const latest = await loadTokens(env);
    if (latest && latest.refresh_token !== row.refresh_token) return latest.access_token;
    throw err;
  }
}

async function accessToken(env) {
  const row = await loadTokens(env);
  if (!row) throw new ShopeeError("/api/v2/auth", "not_connected", "Shopee shop is not connected yet");
  if (row.expires_at - Date.now() < 60 * 1000) return refresh(env, row);
  return row.access_token;
}

// Used by the cron: refresh a little early so requests never wait for it
export async function refreshIfNeeded(env) {
  const row = await loadTokens(env);
  if (row && row.expires_at - Date.now() < REFRESH_MARGIN_MS) await refresh(env, row);
}

export async function isConnected(env) {
  if (!env.SHOPEE_PARTNER_KEY || !env.SHOPEE_PARTNER_ID) return false;
  return !!(await loadTokens(env));
}

// Safe summary for the admin page — never the tokens themselves
export async function status(env) {
  const row = await loadTokens(env);
  return {
    partnerKeySet: !!env.SHOPEE_PARTNER_KEY,
    pushKeySet: !!env.SHOPEE_PUSH_KEY,
    partnerId: env.SHOPEE_PARTNER_ID || "",
    shopId: env.SHOPEE_SHOP_ID || "",
    connected: !!row,
    accessTokenExpiresAt: row?.expires_at || null,
    refreshTokenExpiresAt: row?.refresh_expires_at || null,
    authExpiresAt: row?.auth_expire_at || null,
    updatedAt: row?.updated_at || null,
    tokenHint: row ? `…${row.access_token.slice(-4)}` : "",
  };
}

// ---------------------------------------------------------------- shop APIs

async function shopCall(env, path, opts = {}) {
  return call(env, "shop", path, { ...opts, accessToken: await accessToken(env) });
}

// Up to 50 order_sn per call. Returns [] for orders Shopee doesn't know.
export async function getOrderDetails(env, orderSns) {
  const data = await shopCall(env, "/api/v2/order/get_order_detail", {
    query: {
      order_sn_list: orderSns.join(","),
      response_optional_fields: "buyer_user_id,item_list,pay_time,package_list",
    },
  });
  return data.response?.order_list || [];
}

// Orders that changed recently, for catching up on missed pushes (all pages, up to maxPages x 100)
export async function listOrders(env, { status, fromSec, toSec, pageSize = 100, maxPages = 5 }) {
  const out = [];
  let cursor = "";
  for (let page = 0; page < maxPages; page++) {
    const data = await shopCall(env, "/api/v2/order/get_order_list", {
      query: {
        time_range_field: "update_time",
        time_from: fromSec,
        time_to: toSec,
        page_size: pageSize,
        ...(cursor ? { cursor } : {}),
        order_status: status,
        response_optional_fields: "order_status",
      },
    });
    out.push(...(data.response?.order_list || []));
    if (!data.response?.more || !data.response?.next_cursor) break;
    cursor = data.response.next_cursor;
  }
  return out;
}

// Variations of one item: [{ modelId, name, available }]. Items without variations return [].
// Name = each tier's option, e.g. tier_index [1, 0] -> "Questions + Answers / Form 4"
export async function getModelList(env, itemId) {
  const data = await shopCall(env, "/api/v2/product/get_model_list", { query: { item_id: itemId } });
  const tiers = data.response?.tier_variation || [];
  return (data.response?.model || []).map((m) => ({
    modelId: String(m.model_id),
    name: (m.tier_index || []).map((t, i) => tiers[i]?.option_list?.[t]?.option).filter(Boolean).join(" / ") ||
      m.model_sku || `Model ${m.model_id}`,
    available: m.model_status !== "MODEL_UNAVAILABLE",
  }));
}

export async function getShippingParameter(env, orderSn) {
  const data = await shopCall(env, "/api/v2/logistics/get_shipping_parameter", { query: { order_sn: orderSn } });
  return data.response || {};
}

export async function shipOrder(env, body) {
  return shopCall(env, "/api/v2/logistics/ship_order", { body });
}

// Order card (the "this order" bubble). Shopee requires order information in the FIRST API message
// when the buyer has never chatted with the shop (error first_chat_without_order_info).
export async function sendOrderCard(env, buyerUserId, orderSn) {
  return shopCall(env, "/api/v2/sellerchat/send_message", {
    body: { to_id: Number(buyerUserId), message_type: "order", content: { order_sn: orderSn } },
  });
}

// Text message to a buyer. Format: to_id + message_type "text" + content.text
export async function sendChat(env, buyerUserId, text) {
  return shopCall(env, "/api/v2/sellerchat/send_message", {
    body: { to_id: Number(buyerUserId), message_type: "text", content: { text } },
  });
}
