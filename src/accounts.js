// Account stock: encryption + handing out accounts to orders.
//
// Passwords are encrypted with AES-GCM. The key comes from the Worker secret ACCOUNTS_ENC_KEY
// (any long random text; it is hashed with SHA-256 into a 256-bit key). Passwords are never logged.

// Most accounts per order line, so one order can't empty the stock by mistake
const MAX_PER_LINE = 20;

// ---------------------------------------------------------------- encryption

const keyCache = new Map();

async function aesKey(env) {
  const secret = env.ACCOUNTS_ENC_KEY;
  if (!secret) throw new Error("ACCOUNTS_ENC_KEY secret is not set");
  let key = keyCache.get(secret);
  if (!key) {
    const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
    key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    keyCache.set(secret, key);
  }
  return key;
}

const toB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// Stored as "v1.<iv>.<ciphertext>" (base64)
export async function encryptPassword(env, password) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), new TextEncoder().encode(password));
  return `v1.${toB64(iv)}.${toB64(data)}`;
}

export async function decryptPassword(env, stored) {
  const [version, iv, data] = String(stored).split(".");
  if (version !== "v1") throw new Error("Unknown password format");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv) }, await aesKey(env), fromB64(data));
  return new TextDecoder().decode(plain);
}

// ---------------------------------------------------------------- which items are accounts

// Every item/variation you have ever added stock for: Set of "item:model" and "item:*" (any variation)
export async function accountKeys(env) {
  const { results } = await env.DB.prepare("SELECT DISTINCT item_id, model_id FROM account_stock").all();
  return new Set(results.map((r) => `${r.item_id}:${r.model_id ?? "*"}`));
}

// line = { item, model } (model null for orders saved before variation support)
export function isAccountLine(keys, line) {
  if (keys.has(`${line.item}:*`)) return true;
  if (line.model === null) return [...keys].some((k) => k.startsWith(`${line.item}:`));
  return keys.has(`${line.item}:${line.model}`);
}

// ---------------------------------------------------------------- handing out accounts

// Give the order one account per quantity for each account line. Safe when several requests run at once:
// each account is taken by ONE statement that only succeeds if the account is still available AND the
// order line still needs one, so an account never goes to two orders and an order never gets too many.
// Returns { accounts: [{ id, email, password, line }], short } — short = not enough stock.
export async function assignAccounts(env, orderSn, lines) {
  let short = false;
  for (const line of lines) {
    const model = line.model ?? "0";
    const lineKey = `${line.item}:${model}`;
    const qty = Math.min(Math.max(parseInt(line.qty, 10) || 1, 1), MAX_PER_LINE);
    const { have } = await env.DB.prepare(
      "SELECT COUNT(*) AS have FROM account_stock WHERE order_sn = ? AND order_line = ? AND status = 'delivered'"
    ).bind(orderSn, lineKey).first();
    for (let i = have; i < qty; i++) {
      const got = await env.DB.prepare(
        `UPDATE account_stock SET status = 'delivered', order_sn = ?1, order_line = ?2, delivered_at = datetime('now')
         WHERE status = 'available'
           AND id = (SELECT id FROM account_stock
                     WHERE status = 'available' AND item_id = ?3 AND (model_id = ?4 OR model_id IS NULL)
                     ORDER BY model_id IS NULL, id LIMIT 1)
           AND (SELECT COUNT(*) FROM account_stock WHERE order_sn = ?1 AND order_line = ?2 AND status = 'delivered') < ?5
         RETURNING id`
      ).bind(orderSn, lineKey, line.item, model, qty).first();
      if (!got) {
        // Either another request just finished this line, or there is no stock left
        const { now } = await env.DB.prepare(
          "SELECT COUNT(*) AS now FROM account_stock WHERE order_sn = ? AND order_line = ? AND status = 'delivered'"
        ).bind(orderSn, lineKey).first();
        if (now < qty) short = true;
        break;
      }
    }
  }
  return { accounts: await deliveredAccounts(env, orderSn), short };
}

// The accounts an order already has (same ones every time the buyer redeems)
export async function deliveredAccounts(env, orderSn) {
  const { results } = await env.DB.prepare(
    "SELECT id, email, password_encrypted, order_line FROM account_stock WHERE order_sn = ? AND status = 'delivered' ORDER BY id"
  ).bind(orderSn).all();
  const out = [];
  for (const r of results) {
    out.push({ id: r.id, email: r.email, password: await decryptPassword(env, r.password_encrypted), line: r.order_line });
  }
  return out;
}

// Admin "Replace": the old account becomes 'problem', the same order line gets a fresh one
export async function replaceAccount(env, id) {
  const old = await env.DB.prepare("SELECT * FROM account_stock WHERE id = ? AND status = 'delivered'").bind(id).first();
  if (!old) return { error: "Only a delivered account can be replaced." };
  // The line keeps the same number of accounts: count them before taking this one away
  const { qty } = await env.DB.prepare(
    "SELECT COUNT(*) AS qty FROM account_stock WHERE order_sn = ? AND order_line = ? AND status = 'delivered'"
  ).bind(old.order_sn, old.order_line).first();
  const taken = await env.DB.prepare("UPDATE account_stock SET status = 'problem' WHERE id = ? AND status = 'delivered'").bind(id).run();
  if (taken.meta.changes !== 1) return { error: "This account was already replaced." };
  const [item, model] = String(old.order_line).split(":");
  const { short } = await assignAccounts(env, old.order_sn, [{ item, model, qty }]);
  if (short) {
    await env.DB.prepare("UPDATE account_stock SET status = 'delivered' WHERE id = ?").bind(id).run();
    return { error: "No available stock for this item — add accounts first." };
  }
  return { ok: true };
}

// "email:password" lines -> [{ email, password }] (split at the FIRST colon; passwords may contain ':')
export function parseStockLines(text) {
  const good = [];
  let invalid = 0;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf(":");
    const email = at > 0 ? line.slice(0, at).trim() : "";
    const password = at > 0 ? line.slice(at + 1) : "";
    if (!email || !password || email.length > 200 || password.length > 200) invalid++;
    else good.push({ email, password });
  }
  return { good, invalid };
}
