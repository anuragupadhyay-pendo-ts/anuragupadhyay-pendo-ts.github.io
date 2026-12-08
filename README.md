# PizzaCRM / Bazaar Demo: Pendo test store with OTP login and a database

A static storefront (`index.html`, hosted on GitHub Pages) plus a tiny backend (`backend/worker.js`, hosted free on Cloudflare Workers with a D1 database).


```
index.html            the store (GitHub Pages serves this)
admin.html            order admin page: change order statuses without code
backend/worker.js     the API: verifies MSG91 tokens, stores users + orders
backend/wrangler.toml only needed if you deploy with the command line
```

Why two parts: GitHub Pages can only serve files. Verifying an OTP needs your MSG91 **auth key**, which must never appear in a public repo, and saving users and orders needs a database. The Worker does both.

---

## 1. Configure the MSG91 widget (dashboard)

In MSG91 → OTP → your widget (ID `36696a6d4b4f323434373336`):

1. **Captcha: disabled.** The docs say captcha must be off for this integration.
2. **Contact point: mobile number and email** (the login screen offers both).
3. **Channels:** mobile → SMS as the **primary** channel, plus Voice and WhatsApp as resend channels. Email → Email.
   - The first code always goes out on the widget's primary channel (you can also set the primary channel per country under Advanced settings). Voice and WhatsApp are sent from the resend buttons on the OTP screen.
4. **Mobile Integration: off. Invisible OTP: off.** (Those are for mobile apps only.)
5. Keep your **AuthKey** handy (MSG91 → profile → Authkey). You will paste it into Cloudflare in step 2. Do not paste it into index.html, GitHub or chat.

## 2. Deploy the backend (Cloudflare dashboard, no command line)

1. Create a free account at cloudflare.com.
2. **Workers & Pages → Create → Create Worker.** Name it `pizzacrm-api` and click **Deploy**.
3. Click **Edit code**, delete everything, paste the full contents of `backend/worker.js`, click **Deploy**.
4. **Storage & Databases → D1 → Create database.** Name it `pizzacrm`.
5. Open your Worker → **Settings → Bindings → Add → D1 database.** Variable name must be exactly `DB`. Pick `pizzacrm`. Save.
6. Worker → **Settings → Variables and Secrets → Add:**
   | Name | Type | Value |
   |---|---|---|
   | `MSG91_AUTHKEY` | Secret | your MSG91 auth key |
   | `ALLOWED_ORIGINS` | Text | your GitHub Pages address, e.g. `https://yourname.github.io` (no trailing slash) |
   | `ADMIN_KEY` | Secret | any long random string. Needed for the order status API, the admin page and the data export |
7. Deploy again if asked. Open `https://pizzacrm-api.<your-subdomain>.workers.dev/api/health`. You should see `"ok":true` and `"msg91_authkey_configured":true`. The tables are created automatically on the first request.

Cloudflare renames menu items now and then. If a label differs, look for the same idea (bindings, variables and secrets).

## 3. Publish the store (GitHub Desktop)

Put `index.html`, `backend/` and `README.md` in a new repository, commit, publish it as a **public** repository, then **Settings → Pages → Deploy from a branch → main / (root)**. The address is `https://<username>.github.io` (repo named `<username>.github.io`) or `https://<username>.github.io/<repo-name>`.

## 4. Connect everything

Open the live store and click **⚙ Pendo Setup**:

- **Pendo API key + region** → *Save & load Pendo*.
- **Backend URL** → your `workers.dev` address → *Save backend settings*, then *Test backend*. It should say the backend is reachable and the MSG91 key is configured.
- Make sure the GitHub Pages address is allowed for your app in Pendo.

To avoid typing these on every browser, set `DEFAULT_API_KEY` and `DEFAULT_BACKEND_URL` near the top of the script in `index.html`.

## What the site does

| Feature | Behaviour |
|---|---|
| OTP login | MSG91 widget with `exposeMethods: true` and your own UI. First code via SMS (or Email). Resend by SMS / Voice call / WhatsApp. |
| Server check | The widget's access token is sent to `/api/auth/verify`, which calls MSG91 `verifyAccessToken` with the secret auth key. Only then is a session created. |
| Guest | "Continue as guest" works everywhere. Guests are stored in the database too. If a guest later logs in, their orders move to the new account. |
| Profile | After first login: name, email, phone, country, address, city, state, PIN, date of birth, gender, language, marketing opt-in. Editable later on the Account page. |
| Pendo identity | Logged in: visitor ID = internal user ID (not the phone number). Guest: Pendo anonymous visitor with `guest_id`. Before login: anonymous. |
| Pendo metadata | name, email, country, state, city, PIN, language, gender, age group (not the birth date), marketing opt-in, login method, user type, profile complete, signup date, total orders, lifetime value. Account: ID, name, plan tier (derived from spend), country. |
| Orders | Cash on delivery is the default and needs no payment. Online options are demo only. Orders (with line items) are saved in the database and listed in **My account** and **My orders**. |
| Export | Download your orders as CSV (one row per item) or JSON from the Account page. |
| Iframes | **Iframes** page: same-origin with the Pendo snippet inside, same-origin without it, and two cross-origin frames. A and B report clicks to the page via `postMessage`. |

Phone number and street address are **not** sent to Pendo by default. Set `PENDO_SEND_PHONE` / `PENDO_SEND_STREET_ADDRESS` to `true` in `index.html` if you want them.

## Updating order status (delivered, cancelled, returned…)

Needs the `ADMIN_KEY` secret. Statuses: `placed`, `confirmed`, `packed`, `shipped`, `out_for_delivery`, `delivered`, `cancelled`, `returned`, `refunded`. (Spaces and capitals are fine: "Out For Delivery" works.)

**Without code:** open `https://<you>.github.io/<repo>/admin.html`, enter your backend URL and `ADMIN_KEY`, pick an order, choose a status, add an optional note, click **Update**.

**With the API:**

```
curl -X PUT "https://pizzacrm-api.<subdomain>.workers.dev/api/admin/orders/ORD-XXXXXXX/status" \
  -H "X-Admin-Key: YOUR_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"status":"delivered","note":"Left with security"}'

# list orders (filters: status, user_id, q = order id / name / email / phone, limit)
curl -H "X-Admin-Key: YOUR_ADMIN_KEY" "https://pizzacrm-api.<subdomain>.workers.dev/api/admin/orders?status=shipped"
```

The reply is `{ "changed": true, "previous_status": "...", "order": {…, "events": [...]} }`. POST works as well as PUT.

What happens next:

- The customer's **My orders** and **My account** pages refresh by themselves every 20 seconds (and when the tab regains focus). The status badge changes, the timeline gets a new entry with your note, and a toast appears.
- The store sends a Pendo track event `order_status_update_seen` (`order_id`, `from_status`, `to_status`) and refreshes the visitor metadata: `delivered_orders`, `cancelled_orders`, `returned_orders`, `last_order_status`. Lifetime value no longer counts cancelled, returned or refunded orders.
- The payment status follows along: COD delivered → `paid_cod`; COD cancelled → `not_collected`; online cancelled or returned → `refund_pending`; refunded → `refunded`. You can override it with `"payment_status": "refunded"` (allowed: `pending_cod`, `paid_cod`, `paid_demo`, `not_collected`, `refund_pending`, `refunded`).
- Every change is kept in an `order_events` table (history). The table is created automatically; existing data is untouched.

## Analysing the data

With `ADMIN_KEY` set, download everything (all users' orders, one row per item, with user columns):

```
curl -H "X-Admin-Key: YOUR_ADMIN_KEY" "https://pizzacrm-api.<subdomain>.workers.dev/api/admin/export" -o all-orders.csv
curl -H "X-Admin-Key: YOUR_ADMIN_KEY" "https://pizzacrm-api.<subdomain>.workers.dev/api/admin/export?format=json" -o all-data.json
```

Or open the D1 database in the Cloudflare dashboard and run SQL on the `users`, `orders` and `order_items` tables.

## Things to know

- **Prices come from the browser.** Product names and prices are edited in the store UI, so the backend stores what the page sends. That is fine for a test site, not for real commerce.
- **Which identifier MSG91 verified.** MSG91's docs do not say whether the verify response contains the phone or email that was verified. The backend uses it if present (and rejects a mismatch). If it is absent, the backend trusts the identifier the page sends. For stricter behaviour, add the text variable `REQUIRE_BOUND_IDENTIFIER` = `true`. Logins will then only work if MSG91 returns the verified identifier.
- **Token field.** The page looks for the access token in the usual fields of the `verifyOtp` success response. If login says no token came back, open the log drawer at the bottom of the page: it lists which fields were present.
- **Secrets.** The widget ID and `tokenAuth` in `index.html` are designed to be used in front-end code and will be visible in a public repo. The AuthKey and `ADMIN_KEY` exist only as Cloudflare secrets. If the AuthKey is ever exposed, regenerate it in MSG91.
- **No backend yet?** The store still works: guest checkout and COD orders are kept in the browser only, and OTP login explains that a backend is needed.
