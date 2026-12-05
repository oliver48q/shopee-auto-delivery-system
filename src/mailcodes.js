// Microsoft security codes for delivered Outlook / Hotmail accounts.
//
// The buyer logs in to the account; Microsoft sends a code to your recovery Gmail (MS_RECOVERY_EMAIL).
// A Google Apps Script in that Gmail (tools/gmail-code-forwarder.gs) sends each Microsoft email here every minute.
// The buyer presses "Get verification code" on the account store and sees the code — but only:
//   - for an account delivered to THEIR order (Microsoft writes the account hidden, e.g. "da**5@outlook.com"),
//   - from the Microsoft security sender,
//   - received in the last SHOW_MINUTES minutes.

export const MICROSOFT_SENDER = "account-security-noreply@accountprotection.microsoft.com";
const SHOW_MINUTES = 10;
const KEEP_MS = 2 * 24 * 3600 * 1000;

// Accounts that get the "Get verification code" button
export const isMicrosoftAccount = (email) => /@(outlook|hotmail|live|msn)\.[a-z.]+$/i.test(String(email || "").trim());

// "da**5@outlook.com" matches "name5@outlook.com": same start, same end, same domain
export function maskMatches(masked, email) {
  const m = /^([^*@\s]*)\*+([^*@\s]*)@([^@\s]+)$/.exec(String(masked || "").toLowerCase());
  if (!m) return false;
  const [local = "", domain = ""] = String(email || "").toLowerCase().trim().split("@");
  return domain === m[3] && local.length > m[1].length + m[2].length && local.startsWith(m[1]) && local.endsWith(m[2]);
}

// The hidden account and the code from the email text
export function parseEmail(text) {
  const t = String(text || "").replace(/\s+/g, " ");
  const masked = (/([A-Za-z0-9._%+-]*\*+[A-Za-z0-9._%+-]*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/.exec(t) || [])[1] || "";
  const code = (/security code\s*:?\s*(\d{4,10})\b/i.exec(t) || /\b(\d{6,8})\b/.exec(t) || [])[1] || "";
  return { masked: masked.toLowerCase().replace(/\.$/, ""), code };
}

const cleanGmail = (v) => String(v || "").trim().toLowerCase();
// The recovery Gmail(s) you accept codes from ("a@gmail.com, b@gmail.com"); the first one is shown to buyers
export const recoveryEmails = (env) => String(env.MS_RECOVERY_EMAIL || "").split(/[,\s]+/).map(cleanGmail).filter(Boolean);

// From the Apps Script: { gmail, emails: [{ id, from, date, body }] }. Returns { saved, skipped }.
export async function push(env, data) {
  const gmail = cleanGmail(data && data.gmail);
  const allowed = recoveryEmails(env);
  if (allowed.length && !allowed.includes(gmail)) return { error: `Codes from ${gmail || "this Gmail"} are not accepted (see MS_RECOVERY_EMAIL).` };
  const list = Array.isArray(data && data.emails) ? data.emails.slice(0, 50) : [];
  let saved = 0, skipped = 0;
  for (const e of list) {
    const id = String((e && e.id) || "").slice(0, 200);
    const from = String((e && e.from) || "").toLowerCase();
    const { masked, code } = parseEmail(e && e.body);
    const when = Number(e && e.date);
    // Only Microsoft's security sender ("Microsoft account team <account-security-noreply@...>")
    if (!id || !from.includes(MICROSOFT_SENDER) || !masked || !code || !(when > 0)) { skipped++; continue; }
    const r = await env.DB.prepare(
      "INSERT INTO mail_codes (msg_id, gmail, masked, code, received_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (msg_id) DO NOTHING"
    ).bind(id, gmail, masked, code, Math.min(when, Date.now())).run();
    if (r.meta.changes) saved++;
  }
  await env.DB.prepare("DELETE FROM mail_codes WHERE received_at < ?").bind(Date.now() - KEEP_MS).run();
  return { saved, skipped };
}

// Codes for one account of an order: [{ code, ageSec }] newest first, plus shared = another delivered
// account looks the same when hidden (the code might be for that one).
export async function codesFor(env, orderSn, email, deliveredEmails) {
  const mine = String(email || "").toLowerCase().trim();
  if (!deliveredEmails.map((x) => String(x).toLowerCase().trim()).includes(mine)) return { error: "This account is not part of your order." };
  const since = Date.now() - SHOW_MINUTES * 60 * 1000;
  const { results } = await env.DB.prepare(
    "SELECT id, masked, code, received_at FROM mail_codes WHERE received_at > ? ORDER BY received_at DESC LIMIT 200"
  ).bind(since).all();
  const rows = results.filter((r) => maskMatches(r.masked, mine));
  if (rows.length) {
    await env.DB.batch(rows.map((r) => env.DB.prepare(
      "UPDATE mail_codes SET seen_order = COALESCE(seen_order, ?), seen_at = COALESCE(seen_at, datetime('now')) WHERE id = ?"
    ).bind(orderSn, r.id)));
  }
  let shared = false;
  if (rows.length) {
    const domain = mine.split("@")[1];
    const { results: others } = await env.DB.prepare(
      "SELECT email FROM account_stock WHERE status = 'delivered' AND lower(email) LIKE ? AND lower(email) != ? LIMIT 500"
    ).bind(`${mine.slice(0, 1)}%@${domain}`, mine).all();
    shared = rows.some((r) => others.some((o) => maskMatches(r.masked, o.email)));
  }
  return {
    codes: rows.slice(0, 5).map((r) => ({ code: r.code, ageSec: Math.max(Math.round((Date.now() - r.received_at) / 1000), 0) })),
    shared,
    showMinutes: SHOW_MINUTES,
  };
}

// Admin log: the latest codes received
export async function latest(env) {
  const { results } = await env.DB.prepare(
    "SELECT gmail, masked, code, received_at, seen_order, seen_at FROM mail_codes ORDER BY received_at DESC LIMIT 50"
  ).all();
  return results;
}
