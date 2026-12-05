# Notes Redeem Website — Setup Guide

Buyers enter their Shopee Order ID and download the study notes they bought.
It runs on **Cloudflare's free plan**. You don't need AWS or a server.

| Page | Who uses it | Address |
|---|---|---|
| Redeem page (PDF) | Buyers | `https://pdf-redeem.YOUR-SUBDOMAIN.workers.dev/` |
| Account store | Buyers | `https://acc.YOUR-SUBDOMAIN.workers.dev/` |
| OTP number page (HeroSMS) | Buyers | `https://pdf-redeem.YOUR-SUBDOMAIN.workers.dev/otp` |
| Admin page | You | `https://pdf-redeem.YOUR-SUBDOMAIN.workers.dev/admin.html` (only on this address) |

---

## How it works

| Step | What happens |
|---|---|
| 1 | Buyer pays on Shopee |
| 2 | Shopee tells the site about the order (push notification) |
| 3 | If the order has one of your notes items, the buyer gets **one** Shopee chat message with a redeem link (Order ID already filled in) |
| 4 | Buyer opens the link, passes the Cloudflare check, and the site checks the order **live with Shopee**: paid, from your shop, not cancelled/returned/refunded |
| 5 | The buyer gets download links for notes linked to the **Item IDs** (and, if you chose them, the **variations**) in their order |
| 6 | The site then ships the order on Shopee automatically (only if **every** item is a notes item) |
| 7 | If the buyer never redeems, the order is shipped automatically 12 hours before Shopee's ship-by date |
| 8 | Each order can redeem up to 3 times (you can change this), and links expire after 24 hours |

Backup: if the Shopee connection is down, you can still import Seller Centre exports. Those orders get notes by **keyword**.

---

## One-time setup (first install)

You type the commands below in a **terminal**:
- Windows: open the project folder, click the address bar, type `cmd`, then press Enter.
- Mac: right-click the folder and choose "New Terminal at Folder".

| # | Do this | Command / where |
|---|---|---|
| 1 | Install **Node.js** (the LTS version) | https://nodejs.org |
| 2 | Create a free Cloudflare account | https://dash.cloudflare.com/sign-up |
| 3 | Install the project tools | `npm install` |
| 4 | Log in to Cloudflare (a browser window opens) | `npx wrangler login` |
| 4b | Copy `wrangler.example.toml` to `wrangler.toml` (your own settings; it is not uploaded to GitHub) | `copy wrangler.example.toml wrangler.toml` |
| 5 | Create the database | `npx wrangler d1 create notes-redeem-db` |
| 6 | Copy the `database_id` it prints into `wrangler.toml` | open `wrangler.toml` in Notepad |
| 7 | Create the database tables | `npm run db:remote` then `npm run db:migrate:remote` |
| 8 | Create the file storage | `npx wrangler kv namespace create NOTES` |
| 9 | Copy the `id` it prints into `wrangler.toml` under `[[kv_namespaces]]` | open `wrangler.toml` in Notepad |
| 10 | Set your admin password (choose a long one) | `npx wrangler secret put ADMIN_PASSWORD` |
| 11 | Put the site online | `npm run deploy` |

Then do **Turnstile** and **Connect Shopee** below.

### Turn on the real security check (Turnstile)

Put your own Turnstile key in before real buyers use the site:

| # | Do this |
|---|---|
| a | Dashboard → **Turnstile** → Add widget. Hostname: your site address, without `https://`. |
| b | Copy the **Site Key** into `wrangler.toml`, replacing `YOUR_TURNSTILE_SITE_KEY` |
| c | Run `npx wrangler secret put TURNSTILE_SECRET` and paste the **Secret Key** |
| d | Run `npm run deploy` again |

---

## Connect Shopee (Open Platform)

Put your Partner ID (`SHOPEE_PARTNER_ID`) and Shop ID (`SHOPEE_SHOP_ID`) in `wrangler.toml` under `[vars]`; the chat text is there too.
**Never** put a Shopee key in any file or chat — they are Cloudflare secrets. Shopee gives you **two** keys:

| Secret | Where to find it in the Shopee console | Used for |
|---|---|---|
| `SHOPEE_PARTNER_KEY` | App details → **Live API Partner Key** | All normal API calls (orders, shipping, chat, tokens) |
| `SHOPEE_PUSH_KEY` | Push Mechanism → **Live Push Setting** → **Live Push Partner Key** | Checking that push notifications really come from Shopee |

| # | Do this | Command / where |
|---|---|---|
| 1 | Add the new database columns (keeps all your data). Run it again whenever a new file appears in `migrations/` — it only applies the new ones. | `npm run db:migrate:remote` |
| 2 | Save the **Live API Partner Key** as a secret (paste it when asked) | `npx wrangler secret put SHOPEE_PARTNER_KEY` |
| 2b | Save the **Live Push Partner Key** as a secret (paste it when asked) | `npx wrangler secret put SHOPEE_PUSH_KEY` |
| 3 | Put the new code online | `npm run deploy` |
| 4 | Shopee console → your app → **Live Redirect URL Domain**: `pdf-redeem.YOUR-SUBDOMAIN.workers.dev` | https://open.shopee.com → Console |
| 5 | Shopee console → **Push Mechanism** → Set Push → Live Call Back URL: `https://pdf-redeem.YOUR-SUBDOMAIN.workers.dev/shopee/push` → Verify | Console |
| 6 | Turn on **Order Status Update Push** (code 3), **Return Updates Push** (code 29) and **Open API Authorization Expiry** (code 12), then save | Console |
| 7 | Admin page → **Connect Shopee shop** → log in with your shop → Confirm Authorization | Admin page |
| 8 | Admin page → **Your notes** → **Edit** each note and add its Shopee Item ID | Admin page |

The Item ID is the last number in the product link (`shopee.com.my/product/<shop id>/<item id>`).

**Tokens:** the shop login (access token) lasts 4 hours and renews itself through a scheduled job that runs every 10 minutes (the same job picks up new paid orders). The Shopee authorization itself lasts up to 1 year — when it ends, click **Connect Shopee shop** again. Your Live Key also has an expiry date in the Shopee console; when you get a new key, run step 2 again. If the Push Partner Key changes, run step 2b again.

If `SHOPEE_PUSH_KEY` is not set, push checks fall back to `SHOPEE_PARTNER_KEY` (the admin page shows a ⚠️ when this happens). If the console's push **Verify** fails, the push key is usually missing or wrong.

---

## Account store

Sells accounts you created yourself, on its own page (**Account Store** (name set by `ACC_SHOP_NAME`)) at `https://acc.YOUR-SUBDOMAIN.workers.dev`.
It uses the same database, admin page and Shopee connection as the PDF site.

| What | How it works |
|---|---|
| Stock | Admin page → **Account stock** → Item ID (optional: **Load variations** → pick one) → paste `email:password` lines → **Add accounts** |
| Passwords | Encrypted in the database with the secret `ACCOUNTS_ENC_KEY`. Never shown on the admin page or in logs. |
| Redeem | One account per quantity bought. Redeeming again shows the **same** accounts. Two buyers can never get the same account. |
| Out of stock | Buyer sees "Out of stock, please contact the seller on Shopee chat". The order is **not** shipped (order log: **Out of stock**). Add stock, then press **Retry ship**. |
| Wrong page | An account order on the PDF page (or the other way round) shows "Please redeem at …" with the right link. Orders with both get both on either page. |
| Chat | Account orders get `CHAT_MESSAGE_ACC`, PDF orders `CHAT_MESSAGE`, orders with both get one message with both links |
| Shipping | Auto-ship only when **every** item is an account item and all accounts were handed out. PDF + account orders ship manually. Unredeemed account orders get their accounts reserved and ship 12 hours before the ship-by date. |
| Bad account | **Account stock** → list "Delivered" → **Replace**: the order gets a new account, the old one becomes "Problem". The buyer sees the new one when they redeem again (press **Reset** on the order if they used all their redeems). |
| Low stock | Fewer than 5 available shows a red **low stock** warning. Change the number in the box under the stock table (remembered in your browser). |
| Move an account to another variation | **Account stock** → list **Available** → **Edit** → after email and password, type the number of the variation (empty = keep). Only for accounts not given to anyone yet. |
| Move stock to another product | **Move** on a row of the stock table → type the new Item ID → pick a variation → type **how many** (empty = all; the oldest accounts go first). Only **available** accounts move; delivered ones stay. Buyers of the new item who were waiting for stock get their chat. |
| Remark on each account | Admin page → **🗂️ Stock database**: every account of every product (any status), filter by product / status, search email, order or remark. Type in the **Remark** box and press Enter (saved). Tick several accounts → type a remark → **Set remark** to label a whole batch. You can also fill **Remark for these accounts** when you **Add accounts**. Only you see remarks; passwords are never shown there. |
| Note for a product | **Remark** on the product's first row in the stock table. Only you see it. Empty = remove. |
| Remove a product from the stock table | **Delete product** on its first row. Deletes its available + problem accounts; delivered ones are kept so those buyers can still open their link. Adding stock to that Item ID later shows it again. |
| Rename a variation | **Rename** on its row in the stock table. Only changes the name on your admin page, not on Shopee. |
| See an account's password | **Account stock** → list → **Show** next to `••••••`. It hides again after 30 seconds (or click **Hide**). |
| Change an account's email or password | **Account stock** → list → **Edit**. Leave the password empty to keep it. Works for delivered accounts too — the buyer sees the new details next time they open their link. |
| Orders before the first stock | Paid orders of an item that had no accounts yet get no chat. When you **Add accounts** for that item, the site sends them the chat (once each, up to 10 per click). |

**Limits:** accounts only work for orders that come through the Shopee connection (not imported exports). If an order is cancelled after the buyer saw the account, the site can't take it back — change that account's password yourself.

### One-time setup for the account store

Run these in the project folder, in this order:

| # | Do this | Command / where |
|---|---|---|
| 1 | Make the encryption key. This prints a random key — **copy it into your password manager** (if it's lost, stored passwords can't be read). Never paste it into a chat. | `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` |
| 2 | Save it as a secret (paste the key when asked) | `npx wrangler secret put ACCOUNTS_ENC_KEY` |
| 3 | Add the account table (keeps all data) | `npm run db:migrate:remote` |
| 4 | Put the main site online | `npm run deploy` |
| 5 | Put the account store address online (the small `acc` Worker) | `npm run deploy:acc` |
| 6 | Cloudflare → **Turnstile** → your widget → Hostnames: add `acc.YOUR-SUBDOMAIN.workers.dev` | Cloudflare dashboard |

The `acc` Worker (folder `acc-proxy/`) only forwards to the main Worker. On its address, `/admin`, `/admin.html`, `/api/admin/*` and `/shopee/*` return "Not found".

---

## OTP numbers (HeroSMS)

Sells one-time phone numbers for receiving a verification SMS. The numbers come from your [HeroSMS](https://hero-sms.com) balance.
Buyers use the OTP page at `https://pdf-redeem.YOUR-SUBDOMAIN.workers.dev/otp`.

| What | How it works |
|---|---|
| Link a product | Admin page → **OTP numbers** → Item ID (optional: **Load variations** → pick one) → HeroSMS **service** and **country** → optional max price and name → **Save**. Saving the same Item ID + variation again changes it. A variation setting wins over "All variations". |
| Buyer | Opens the link from the chat, passes the security check, presses **Get number**, types the number into the app, and the code appears on the page. One number per quantity bought (max 5 per item). |
| Cost | A number is rented (and paid from HeroSMS) only when the buyer presses **Get number** — not when they pay on Shopee. The page shows HeroSMS's current price when you pick a service + country. **Max price** stops numbers above that price (buyer sees "try again later"). |
| Cheapest offer | HeroSMS sells each service + country at several prices. The site always tries the **cheapest offer first** and only moves to the next cheapest when that one has no numbers left (up to 5 offers, never above your max price). When you pick a service + country, the admin page shows the cheapest offer now. If HeroSMS gives no offer list, it rents with your max price. |
| One number per OTP bought | The buyer gets a **new number only while no code has arrived**: after `OTP_MINUTES` (20) without a code the number is cancelled and HeroSMS refunds it, and after 2 minutes the buyer can also cancel it themselves (**No code? Cancel and get a new number**). Each OTP bought can try `OTP_MAX_TRIES` (5) numbers (2 min 20 s before the buyer can cancel one). After that the buyer is told to message you. |
| More codes | Once a code has arrived, the number is the buyer's for good — no new number. While the number is still active (20 minutes from renting) they can press **Get a new code (same number)**, then "resend code" in the app; the new code replaces the old one on the page. No limit, and no new rental. The log shows every code (`483921 → 559102`). |
| Refresh | The buyer can refresh the page in the same tab without using a redeem. Each new "Continue" with the Order ID counts as a redeem (`MAX_REDEEMS`). |
| Chat | OTP orders get `CHAT_MESSAGE_OTP`. Orders with PDF/account items too get one message with all the links; the PDF page also shows a link to the OTP page. |
| Blocking | Admin → **OTP numbers** → **Blocked orders** (or **Block** in the numbers log). A blocked order can't open the OTP page at all: no number, no code. Numbers still waiting for an SMS are cancelled and refunded. **Unblock** undoes it. |
| Shipping | An OTP-only order ships automatically as soon as the buyer opens the OTP page, **code or no code**. If the buyer never opens it, it ships 12 hours before the ship-by date like other orders. If no code ever arrives, the order is just left as it is: nothing is cancelled or refunded. Orders mixing OTP with PDF/account items ship manually. |
| Log | **Numbers rented**: every number with its code, status (code received / no code, refunded / failed + reason) and cost. The Orders page shows `OTP ×1` under Delivered. |
| Balance | Shown at the top of the **OTP numbers** page (red when below 1). Top up on the HeroSMS website. If the balance runs out, buyers see "Can't get a number right now". |

**Limits:** only orders that come through the Shopee connection (not imported exports). The code can only be read on the OTP page (only the code is shown, not the full SMS text).

### One-time setup for OTP numbers

| # | Do this | Command / where |
|---|---|---|
| 1 | HeroSMS → your profile → **API** → copy your API key. Never paste it into a chat or `wrangler.toml`. | hero-sms.com |
| 2 | Save it as a secret (paste the key when asked) | `npx wrangler secret put HEROSMS_API_KEY` |
| 3 | Add the OTP tables (keeps all data; applies `0006`, `0007`, `0008` (stock remarks) and `0009` (blocked OTP orders)) | `npm run db:migrate:remote` |
| 4 | Put the site online | `npm run deploy` |
| 5 | Admin page → **OTP numbers**: check the balance shows, then link your products | Admin page |

---

## Microsoft security codes (Outlook / Hotmail accounts)

When a buyer logs in to an Outlook / Hotmail account from the account store, Microsoft may ask for a security code sent to the recovery email. The buyer gets it on the account store themselves:

| | |
|---|---|
| Buyer | Under each Outlook / Hotmail / Live account there are steps ("choose **Email**, type `your-recovery@gmail.com`, press **Send code**") and a **Get verification code** button. The code shows within about a minute. |
| Safe | A buyer only sees codes for an account delivered to **their** order (Microsoft writes the account hidden, like `da**5@outlook.com`, and it must match). Only from Microsoft's sender (`account-security-noreply@accountprotection.microsoft.com`), only from your Gmail(s), only codes from the last 10 minutes. Cancelled/refunded orders get nothing. |
| How codes arrive | A small Google Apps Script inside the recovery Gmail sends the Microsoft emails to the site every minute (`tools/gmail-code-forwarder.gs`). No domain needed. |
| Log | Admin → **Accounts** → **Microsoft security codes**: every code received and which order saw it. |
| Several Gmails | Put the script in each Gmail and list them in `MS_RECOVERY_EMAIL` (`"a@gmail.com, b@gmail.com"`). Buyers are told the first one. |

**Setup (once):**

| Step | What to do | Command / where |
|---|---|---|
| 1 | Make up a long random key (e.g. 40+ letters and numbers) and save it as a secret | `npx wrangler secret put MAIL_PUSH_KEY` |
| 2 | Check `MS_RECOVERY_EMAIL` in `wrangler.toml` is your recovery Gmail | `wrangler.toml` |
| 3 | Add the codes table (applies `0010`) | `npm run db:migrate:remote` |
| 4 | Put the site online | `npm run deploy` |
| 5 | In the recovery Gmail: script.google.com → New project → paste `tools/gmail-code-forwarder.gs`, put the same key in `KEY`, run **setup** once and allow it | Google Apps Script |
| 6 | Test: ask Microsoft for a code on one of your accounts → within a minute it shows in Admin → Accounts → Microsoft security codes | Admin page |

---

## Daily use

| Task | How |
|---|---|
| Add new notes | Admin page → Upload notes → title, **Shopee Item IDs**, PDF file |
| Link a note to another product | Admin page → Your notes → **Edit** |
| Only some variations get a PDF (e.g. "Questions only" vs "Questions + Answers") | Type the Item ID → **Load variations** → tick the variations that get this PDF. Tick none = every variation gets it. |
| See what happened to an order | Admin page → Orders: **Chat** (sent/failed), **Redeemed**, **Shipping** + error message |
| Shipping says **Ship manually** | The order has other (non-notes) items. Ship it yourself in Seller Centre. |
| Shipping says **Needs tracking no.** | Shopee asked for a tracking number. The site never makes one up — ship it yourself in Seller Centre. |
| Shipping says **Failed** | Read the error, fix it, then press **Retry ship** |
| Chat says **Failed** | The site never resends a chat by itself. Press **Resend chat** on that order to send the order card + message again. |
| A buyer says "order not found" | They may have typed it wrong, or Shopee is slow. As a backup, export orders and import them, or add the order by hand. |
| A buyer lost their files after 3 redeems | Admin page → Orders → **Reset** on their order |
| Buyer sees "Please press Order Received … for your previous order" | `REQUIRE_ORDER_RECEIVED = "1"`: a buyer must confirm their earlier redeemed + shipped orders in Shopee before redeeming a new one. Set it to `"0"` in `wrangler.toml` and `npm run deploy` to turn it off. Check Shopee's rules — holding back a paid order may count as pressuring buyers. |
| A buyer cancels/refunds | Blocked automatically (Shopee push), and their download links stop working |
| Order shows **Return/refund requested** | The buyer asked Shopee for a return/refund. Their download links stop working immediately and new redeems are blocked. Handle it in Seller Centre. |
| Red box: **Shopee connection expires on …** | Click **Connect Shopee shop** and log in again before that date. The box disappears after reconnecting. |

---

## Test on your own computer (optional)

| # | Command |
|---|---|
| 1 | Copy `.dev.vars.example` and rename the copy to `.dev.vars` (test values only — never your real keys) |
| 2 | `npm run db:local` then `npm run db:migrate:local` |
| 3 | `npm run dev`, then open http://127.0.0.1:8787 and http://127.0.0.1:8787/admin.html |

Locally, Shopee calls go to `SHOPEE_HOST` from `.dev.vars` (a fake server), so nothing real is touched.

---

## Before going live

| Check | Why |
|---|---|
| Don't put the website link in your Shopee listing or shop description | Shopee penalises links that send buyers off-platform |
| The chat message contains the website link | Shopee may flag or block chats with outside links. Watch the **Chat** column; change `CHAT_MESSAGE` in `wrangler.toml` if needed. |
| Only sell notes you wrote yourself | Copies of lecturer slides or textbooks can get listings removed |
| Keep `ADMIN_PASSWORD`, `TURNSTILE_SECRET`, `SHOPEE_PARTNER_KEY`, `SHOPEE_PUSH_KEY`, `ACCOUNTS_ENC_KEY` and `HEROSMS_API_KEY` private | Never put them in `wrangler.toml` or share screenshots of them |
| Don't paste account passwords anywhere except the admin page | They are only stored encrypted |

---

## Files

| File | What it does |
|---|---|
| `src/index.js` | Backend: redeem, downloads, Shopee push, auto chat, auto ship, admin page API, scheduled jobs |
| `src/shopee.js` | Talks to Shopee: signing, tokens, order/shipping/chat APIs |
| `src/accounts.js` | Account stock: password encryption, handing out accounts safely, Replace |
| `public/index.html` | Buyer redeem page for PDFs (`?order=ORDER_ID` fills in the box) |
| `public/acc.html` | Account store page (shown at `acc.YOUR-SUBDOMAIN.workers.dev`) |
| `public/redeem.js` | Shared buyer-page code (security check, redeem, copy buttons) |
| `src/otp.js` | OTP numbers: HeroSMS API, renting/cancelling numbers safely, reading codes |
| `public/otp.html`, `public/otp.js` | OTP number page (`/otp?order=ORDER_ID`) |
| `acc-proxy/` | The small `acc` Worker that forwards the account store address to the main Worker |
| `public/admin.html` | Your admin page |
| `public/style.css` | Colours and layout |
| `schema.sql` | Database tables (first install) |
| `migrations/` | Database changes added later (run with `npm run db:migrate:remote`) |
| `wrangler.example.toml` | Template for `wrangler.toml` (your own copy, kept off GitHub) |
| `wrangler.toml` | Cloudflare settings (shop name, redeem limit, link expiry, Shopee IDs, chat text, scheduled jobs) |
