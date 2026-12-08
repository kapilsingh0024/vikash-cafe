# Zaika Restaurant Software (hardened)

QR table ordering + owner-controlled kitchen/inventory modules + floor + billing + reports + most-sold items. Node 22.13+; QR image generation uses the `qrcode` dependency.

## Private admin entry URL

The admin login is served only at `/admin/<ADMIN_PATH_TOKEN>`; the old predictable `/admin` and `/admin/dashboard` URLs return 404. Set `ADMIN_PATH_TOKEN` to a unique random value containing at least 32 URL-safe characters in Render → Environment. Example generator (run locally, then copy the output into Render; do not commit it):

```bash
openssl rand -hex 32
```

Also set a strong `ADMIN_PASSWORD`. Keep the private admin URL out of customer QR codes and public pages. The secret path is only an extra discovery barrier: it does **not** replace login, session checks, or server-side role authorization. If the token is absent in a local development run, the server generates a fresh random path and prints it in the server log; set it explicitly for stable deployments.

## Run
    npm install
    ADMIN_PASSWORD='choose-a-long-password' SEED=1 node server.js     # SEED=1 = 10,000 demo customers (first run only)

If you omit ADMIN_PASSWORD, a random admin password is printed once on first start. Open http://localhost:3000/admin/<ADMIN_PATH_TOKEN> and log in as `admin`. The public root URL redirects to the customer QR menu at `/menu.html` and never reveals the private admin path.
Then: Admin tab -> add staff accounts, open **View / Download QR** to print a branded card, or use **Change QR** to revoke the previous QR secret and issue a replacement. The QR card prints the restaurant name and table label. New QR links keep the table secret in the URL fragment (not the server-visible query string); rotate older printed QR cards after this update to migrate them.

## Go live safely (REQUIRED for real use)
The server listens on 127.0.0.1 only. To use it from tablets/phones you MUST put HTTPS in front of it, otherwise passwords and
session cookies travel in clear text on your Wi-Fi.

Option A - Caddy (automatic HTTPS, recommended):

    # Caddyfile
    menu.yourrestaurant.com {
        reverse_proxy 127.0.0.1:3000
    }
    # then run the app with:
    TRUST_PROXY=1 COOKIE_SECURE=1 node server.js

Option B - built-in TLS: `HOST=0.0.0.0 TLS_KEY=key.pem TLS_CERT=cert.pem node server.js`

## What is protected
| Threat | Defence |
|---|---|
| Password guessing | scrypt-hashed passwords, 12+ char minimum, 5 failures/15 min lockout per user+IP, constant-time check (no user enumeration) |
| Session theft | Random 256-bit token (only its hash is stored), HttpOnly + SameSite=Strict (+ Secure, __Host- prefix on HTTPS), 8h idle / 12h absolute expiry, logout and password change revoke sessions |
| CSRF | Required custom header + same-origin check on every write |
| XSS | Strict CSP (`script-src 'self'`, no inline script/style), all output HTML-escaped, JSON-only API |
| SQL injection | Parameterised queries only; sort/limit whitelisted; LIKE wildcards escaped |
| Customers faking payments/orders | Customers can only act through their table's secret QR key and their order's secret token; only logged-in staff can confirm payment; prices always come from the server |
| Abuse / DoS | Per-IP rate limits, body-size limits (32 KB; 8 MB for CSV import), request timeouts, order/quantity caps |
| Privilege misuse | Roles: staff vs admin (delete, import, export, users, QR links, audit are admin only) |
| Data leaks | No stack traces to clients, DB in a 0700 folder with 0600 file, only whitelisted static files served (no path traversal), shared-QR table history disabled, order tokens sent in a request header rather than URL, security headers (CSP, X-Frame-Options, nosniff, no-referrer, HSTS on HTTPS) |
| Spreadsheet formula injection | CSV export neutralises cells starting with = + - @ |
| Accountability | Audit log of logins, failures, exports, imports, deletes, payments |

## Honest limits (nothing is "100% secure")
- Security depends on you: HTTPS in production, strong unique passwords, keeping Node and the OS updated.
- Back up `data/zaika.db` regularly (copy it while the app is stopped, or use `sqlite3 data/zaika.db ".backup file"`).
- Rate limits are in memory (reset on restart). Single-server design; for many outlets use Postgres + a managed login provider.
- Card payments here are only *recorded* by staff. Do not add card-number fields - use a certified gateway (Razorpay, Stripe).
- Customer phone numbers are personal data: tell customers why you collect them (India's DPDP Act) and delete on request.

## Patch notes (November 2026)

This patched build includes:
- Customer order tokens are retained after temporary network/429/5xx errors; polling backs off to 8 seconds and retries without deleting local order state.
- Shared-IP request ceilings were raised for busy restaurant Wi-Fi (12,000 general requests/minute; 1,800 public write requests/minute per IP).
- Staff can void/cancel unpaid orders with a reason. Voided orders are excluded from open bills and sales; paid orders cannot be voided.
- Admin Menu tab supports add/edit/hide/show/delete. Menu read API is available to authenticated staff; mutations remain admin-only.
- Admin can add tables and open/close table sessions. New tables start closed; existing seeded tables stay open until closed by admin. A closed table rejects new orders.
- Waiters can pick new orders before customers add more items. Table-wide paid-order history is intentionally not exposed through the shared QR because every guest at the table can scan it. A customer can see only order tokens saved on their own device. QR links are verified before the menu loads.
- India phone numbers are normalized to +91 format; existing duplicate variants are merged at startup and linked orders are reassigned.
- CSV import removes the spreadsheet-safety apostrophe, restores visits/spend/date fields, and matches phone-less customers by email or name. Import/export round-trip was smoke-tested.
- Customer order name is stored; customer can view the combined open table bill from the QR menu. Guest-supplied phone numbers are not linked to CRM identities until phone ownership is verified.
- Floor/kitchen order views use table labels; daily stats use IST date boundaries; uncaught exceptions trigger process exit for supervisor restart.

## Production limitations

The expanded November 2026 build adds initial GST invoice records, Razorpay payment links, privacy consent logging, fine-grained roles, PWA shell, kitchen sound alerts, inventory/recipe tracking, refund requests and local scheduled backups. These are working foundations, not legal/security certification. See the later upgrade notes for the exact assumptions and remaining sign-off items.

## Staff roles and permissions

The owner creates staff accounts from **Admin → Team**. Available roles:

- **Owner:** full access, user management, QR/table sessions, audit log, customer data and exports.
- **Manager:** dashboard, customer records, menu management, floor, kitchen and order operations; cannot manage users, QR secrets or audit logs.
- **Waiter:** floor, table bills and payment confirmation; no customer directory, phone/email list, menu editing or staff administration.
- **Kitchen:** kitchen order queue and forward-only cooking-status updates only; no customer directory, payments, floor controls or staff administration.

Permissions are enforced by the server for every API request, not only by hiding dashboard tabs. Legacy `admin` accounts are mapped to `owner`; legacy `staff` accounts are mapped to `waiter` on startup.


## November 2026 upgrade additions

- Restaurant configuration: name, address, phone, GSTIN, state, invoice prefix and privacy notice.
- Menu now stores GST rate and veg/non-veg classification. GST tax component is calculated as tax-inclusive pricing and a basic CGST/SGST invoice record is created when staff confirms payment or a verified Razorpay payment-link webhook arrives. **Have a CA verify tax rate, invoice wording, place-of-supply and applicability before issuing legal tax invoices.** This build currently assumes intra-state supply and does not calculate IGST or e-invoicing/IRN.
- Razorpay Payment Links integration is available when all three credentials are set, either in Owner → Settings → Payment gateway or as server environment defaults: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`. Saving credentials in the owner dashboard encrypts them at rest; payment links remain disabled until explicitly enabled. In Razorpay Dashboard, create a webhook pointing to `https://YOUR-DOMAIN/api/razorpay/webhook`, subscribe to `payment_link.paid`, and use the same webhook secret. Payment is marked paid only after a valid HMAC-signed webhook with matching payment-link reference and amount. Never expose secrets in frontend code.
- Customer privacy notice is shown during ordering and on `/privacy.html`. Marketing opt-in is disabled until phone ownership verification is implemented; existing consent can still be withdrawn from the order tracking screen. This is a technical consent log, not a substitute for a lawyer-reviewed DPDP notice, grievance process, retention schedule or data-principal request procedure.
- Inventory records, stock movements, low-stock listing and recipe mapping. Stock is deducted when an order moves to `Cooking`, only for ingredients mapped to that menu item. Opening stock and recipes must be entered by the restaurant owner/manager. The owner can disable Inventory; when disabled, inventory/recipe APIs are blocked and stock deduction is paused.
- PWA manifest, service worker, installable app shell and offline fallback. API actions remain online-only; offline orders are never silently accepted.
- Kitchen sound alert for newly arriving orders while the Kitchen tab is open. Browser audio must be unlocked by a user interaction. The owner can disable Kitchen; kitchen queue access and status-update APIs are then blocked, while Floor order intake remains available.
- Daily SQLite backup is attempted on startup and at least every 23 hours, with a manual backup action and 30-file local retention. Backups are stored in `BACKUP_DIR` (defaults to `backups/` beside the app). Set `BACKUP_DIR` to a directory on the same persistent disk as `DB_PATH` when hosting. **On ephemeral hosting this directory is not durable**: attach a persistent disk or configure an off-site backup process. Test restore before real use.
- Refund requests are recorded; owner can process/reject. Razorpay UPI refunds call the Razorpay refund API when the payment ID and credentials are available. Cash/bank/card refunds are marked processed by the owner after the real-world refund is completed.

## Security review update (v1.3)

The source was reviewed and the HTTP/API flows were exercised with the automated smoke test. This is a defensive code review, not a third-party penetration test or a guarantee of zero vulnerabilities.

### Fixes in this update
- Owner-only Kitchen and Inventory switches are stored in SQLite settings. The backend enforces the switches; hiding a tab is not the security control.
- Kitchen status changes are forward-only (`new → cooking → ready → served`); paid orders can only be marked served.
- Public table-wide order history was removed because a shared printed QR is not a per-customer identity. History now uses only order tokens saved on that device.
- Order tracking and invoice reads send the high-entropy order token in `X-Order-Token`, not in the URL query string. New table QR links keep the table token in the URL fragment and send it to the API in `X-Table-Token`; old query-style QR links remain temporarily compatible until rotated.
- QR guest-entered phone numbers are not linked to CRM customer identities without proof of phone ownership. Loyalty redemption is rejected until OTP verification exists.
- Public order creation is rate-limited per table (20 attempts/minute) in addition to existing per-IP limits and open-order caps.
- Customer and staff bestseller views expose item popularity; only authenticated staff receive exact quantities/order counts.

### Security limits still requiring production work
- No MFA/passkeys yet. Use unique 12+ character passwords, restrict owner access and rotate credentials after staff turnover.
- Rate limits are in-memory and reset on restart; a multi-instance deployment needs shared rate limiting (e.g. Redis) and centralized audit logs.
- Use HTTPS only, persistent encrypted storage, off-site backups and tested restores. Do not expose the Node port directly to the internet.
- Run dependency vulnerability checks when installing/updating packages and keep Node.js patched. The project has not undergone an independent external penetration test.
- Loyalty/CRM phone association must remain disabled until OTP verification is implemented end-to-end.

### Required hosting environment

```bash
ADMIN_PASSWORD=use-a-unique-12-plus-character-password
HOST=127.0.0.1
PORT=3000
COOKIE_SECURE=1
TRUST_PROXY=1
RAZORPAY_KEY_ID=rzp_live_...
RAZORPAY_KEY_SECRET=...
RAZORPAY_WEBHOOK_SECRET=...
```

Only set the Razorpay variables after creating the merchant account. Use Razorpay test credentials and test webhook first. Never commit `.env` or credentials. For public use, deploy behind HTTPS and use a persistent disk for the SQLite database and local backups.

### Remaining production sign-off

This is an expanded working baseline, not a claim of legal or security certification. Before accepting live orders: verify GST applicability/rates with a CA; finish place-of-supply/IGST and invoice requirements for the business; configure and test Razorpay live/test webhooks and refunds; configure off-site backups and prove a restore; add real recipe quantities; test all role combinations; and perform a security review. Existing monetary columns are still stored as SQLite REAL (not a full paise migration), so use integer-paise migration before supporting fractional-rupee menu prices or complex split bills. No KOT printer integration, WhatsApp provider integration, full takeaway/delivery workflow, multi-outlet support or end-to-end CI test suite is included yet.


## November 21, 2026 operations upgrade

- Owner can upload/remove a customer-menu background image (JPG/PNG/WebP, maximum 3.5 MB). Images are written to `public/uploads`; use persistent storage and back them up.
- Owner table QR cards are generated locally by the `qrcode` package. Each card includes restaurant name, table label, QR image and scan instructions. **Change QR** rotates the table secret; previously printed codes stop authenticating immediately. QR generation requires `npm install` to install the declared dependency.
- Kitchen queue supports browser-based KOT print/reprint. This is a print dialog workflow, not direct thermal-printer integration.
- Manager/owner Reports tab records expenses and calculates daily net sales and an estimated operating result using recorded refunds, expenses and recipe-linked ingredient stock consumption. It is only as accurate as the expenses and ingredient costs entered; it is not audited accounting or statutory profit.
- Loyalty redemption from QR orders is disabled until phone ownership verification (OTP) is implemented. A guest entering another person's phone number must not gain access to that person's loyalty balance. Existing customer/ledger records are preserved; QR orders do not attach an unverified phone to a CRM profile.
- Existing owner audit log records staff actions; only owner can view it. Low-stock alerts and ingredient recipe mapping remain in Inventory. Most-sold items (paid order quantities over the last 30 days, with all-time fallback) appear in the customer menu, staff Floor/Kitchen views and manager/owner dashboard.
- GST and Non-GST invoices are both generated for staff-confirmed payments and verified Razorpay webhook payments. The invoice mode is snapshotted at payment time; changing the owner setting affects future invoices only.

### Upgrade / deploy

1. Stop the running server and take a verified database + `.zaika-secrets.key` backup.
2. Replace application code with this version, keeping the existing `data/` directory and encryption key.
3. Run `npm install` (required for QR generation), then `npm test`.
4. Start the app with your existing environment variables. Keep HTTPS enabled in production and use persistent storage for SQLite, backups and `public/uploads`.
5. Print a fresh QR card for each table. Rotating a QR invalidates the previous print immediately; replace the physical sticker/card. This also migrates older query-style QR links to fragment-based secrets.

The customer menu's popular list and staff best-seller panels are based on paid orders; if no paid orders exist, the list is empty. Kitchen and Inventory default to enabled on first use; the owner can switch either off in Settings. New QR secrets are stored in URL fragments, not server-visible query strings; rotate old printed QR codes after upgrading. The service worker shell cache is versioned to refresh the updated scripts.

The generated invoice is a technical billing record, not a compliance certification. Confirm GST rates, place-of-supply/IGST, invoice particulars and reward discount tax treatment with a CA before issuing live tax invoices. Current calculations assume intra-state CGST/SGST and do not implement e-invoicing/IRN.


## Loyalty phone verification status

Public QR orders do not attach a guest-entered phone number to a CRM customer. Loyalty redemption from a guest QR order is disabled until phone ownership verification (OTP) is implemented and tested end-to-end. Existing CRM loyalty records remain available to authorized staff; do not re-enable public redemption based only on a typed phone number.

## PostgreSQL mode and hosting configuration

The app uses local SQLite when `DATABASE_URL` is unset. Setting `DATABASE_URL` selects PostgreSQL; `DB_PATH` is then ignored. PostgreSQL startup creates the schema and initial menu/tables when needed. This is a fresh-schema bootstrap, not a SQLite data-copy operation. Integration tests use an isolated schema and are skipped unless `TEST_DATABASE_URL` or `DATABASE_URL` is configured.

For PostgreSQL hosting, add these environment variables through the hosting provider's secret/environment UI (never commit or paste secrets into source):

- `DATABASE_URL` = private PostgreSQL connection string (Neon requires SSL)
- `ADMIN_PASSWORD` = strong initial owner password (12+ characters)
- `ADMIN_PATH_TOKEN` = unique random 32-128 character URL-safe value
- `APP_SECRET_KEY` = stable randomly generated value of at least 32 bytes; preserve it across restarts or encrypted integration credentials cannot be decrypted
- `HOST=0.0.0.0`, `TRUST_PROXY=1`, and the host-provided `PORT`
- `PUBLIC_URL=https://YOUR-SERVICE-DOMAIN`

Generate secret values locally and enter them directly in the hosting UI; do not print or share them in logs. PostgreSQL mode stores uploaded backgrounds/logos in the database, so they do not depend on a local persistent disk. SQLite-only `UPLOAD_DIR`, `DB_PATH`, and `BACKUP_DIR` settings do not provide PostgreSQL persistence.

The in-app backup action is deliberately unavailable in PostgreSQL mode and reports that status in Owner → Settings. Configure provider-managed PostgreSQL backups and verify a restore independently before storing important data. A server-local backup folder is not a PostgreSQL backup strategy. This configuration section is not a deployment verification or availability claim.

For a local PostgreSQL integration run, set `TEST_DATABASE_URL` and `PGSSL=0` for a trusted local database, then run `npm run test:postgres`. Without a database URL, the PostgreSQL integration test is skipped and `npm test` exercises the SQLite smoke suite.

## December 8, 2026 security follow-up

- Public `/` and `/index.html` now lead to the customer QR menu, not the private admin URL.
- QR guest-entered phone numbers are not attached to CRM customer records. Public loyalty redemption remains disabled until phone ownership OTP verification is implemented.
- Customer order history uses only the per-order secret tokens stored on that device; typed names or phone numbers are not identity proof.
- See `SECURITY_REVIEW.md` for the four-role defensive review, regression tests, fixes and remaining production risks.
