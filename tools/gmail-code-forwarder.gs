// Sends Microsoft security-code emails from this Gmail to your site, every minute.
//
// SET UP (once per recovery Gmail):
//  1. Sign in to the recovery Gmail (e.g. your-recovery@gmail.com) and open https://script.google.com -> New project.
//  2. Delete what is there, paste this whole file, and fill in KEY below (the same value as MAIL_PUSH_KEY on the site).
//  3. Choose the function "setup" at the top and press Run. Allow the permissions Google asks for
//     (read Gmail, connect to an external service). "Google hasn't verified this app" -> Advanced -> Go to project:
//     that is normal, it is your own script.
//  From then on it runs by itself every minute. Several Gmails: do the same in each one, and list them all in
//  MS_RECOVERY_EMAIL in wrangler.toml.
//
// Only emails from Microsoft's security sender are sent, only from the last 15 minutes, each one once.

const SITE = "https://pdf-redeem.YOUR-SUBDOMAIN.workers.dev";
const KEY = "PASTE_THE_SAME_KEY_AS_MAIL_PUSH_KEY_HERE";
const SENDER = "account-security-noreply@accountprotection.microsoft.com";
const WINDOW_MS = 15 * 60 * 1000;

function sendCodes() {
  const since = Date.now() - WINDOW_MS;
  const props = PropertiesService.getScriptProperties();
  const sent = JSON.parse(props.getProperty("sent") || "{}");
  const emails = [];
  for (const thread of GmailApp.search("from:" + SENDER + " newer_than:1d", 0, 20)) {
    for (const m of thread.getMessages()) {
      const date = m.getDate().getTime();
      if (date < since || sent[m.getId()]) continue;
      emails.push({ id: m.getId(), from: m.getFrom(), date: date, body: m.getPlainBody().slice(0, 4000) });
    }
  }
  if (!emails.length) return;

  const res = UrlFetchApp.fetch(SITE + "/api/mailcodes/push", {
    method: "post",
    contentType: "application/json",
    headers: { Authorization: "Bearer " + KEY },
    payload: JSON.stringify({ gmail: Session.getEffectiveUser().getEmail(), emails: emails }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error("Site answered " + res.getResponseCode() + ": " + res.getContentText());

  // Remember what was sent (forget it once it is older than the window)
  for (const e of emails) sent[e.id] = e.date;
  for (const id in sent) if (sent[id] < since) delete sent[id];
  props.setProperty("sent", JSON.stringify(sent));
}

// Run once: checks every minute from now on (running it again just resets the timer)
function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("sendCodes").timeBased().everyMinutes(1).create();
  sendCodes();
}
