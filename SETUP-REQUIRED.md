# Zaika: owner setup checklist

The code is prepared, but these values/actions must be supplied by the restaurant owner before live use.

## 1. First launch

- Use Node.js 22.13 or newer.
- Set `ADMIN_PASSWORD` to a unique 12+ character password before first launch.
- Keep `HOST=127.0.0.1` behind an HTTPS reverse proxy. Set `TRUST_PROXY=1` and `COOKIE_SECURE=1` when using that proxy.
- Mount persistent storage and set `DB_PATH` and `BACKUP_DIR` to paths on that disk. Do not use ephemeral container storage for live restaurant data.

## 2. Restaurant settings

Sign in as owner → Settings:

- Enter legal restaurant name, address and contact number.
- Enter the actual GSTIN, state and state code.
- Confirm tax rate and HSN/SAC with your CA; configure each menu item. The current invoice engine assumes tax-inclusive prices and intra-state CGST/SGST.
- Enable GST invoices only after verifying applicability and values.
- Review the privacy notice with the restaurant's legal advisor.

## 3. UPI gateway

- Create/verify the merchant account with Razorpay. Start with test-mode keys.
- Owner → Settings → Payment gateway: enter the Razorpay Key ID, Key Secret and Webhook Secret. Dashboard-saved values are encrypted at rest. Environment variables remain supported as deployment defaults.
- Set `PUBLIC_URL` to the public HTTPS base URL if reverse-proxy headers do not provide the correct public origin.
- In Razorpay Dashboard configure webhook URL `https://YOUR-DOMAIN/api/razorpay/webhook`, event `payment_link.paid`, and the same webhook secret.
- Save credentials, then Owner → Settings → enable Razorpay payment links. Saving payment credentials disables payment links until the owner re-enables them.
- Run a complete test payment and test refund before switching to live keys. Never paste secret keys into chat or the browser.

## 4. Inventory

- Add ingredients and opening stock in Inventory.
- For each menu item, map each ingredient and quantity per serving under Recipe mapping.
- Verify units carefully (kg vs grams, litre vs ml). The system deducts mapped stock when Kitchen marks an order `Cooking`.
- Review low-stock levels and stock movement entries. Owner → Settings can disable Inventory; APIs and stock deduction are then blocked/paused.

## 5. Install / sound / backup

- Open the HTTPS app in Chrome/Edge and use the browser's Install app option. PWA installation requires HTTPS (localhost is also allowed for development).
- If Kitchen is enabled, open the Kitchen tab and click once in the app to unlock browser audio; keep that tab open for sound alerts. Owner → Settings can disable Kitchen; new orders remain visible in Floor.
- Confirm daily backup files are created in `BACKUP_DIR`. Perform a restore drill on a separate test copy before going live. Keep an off-site copy; local backups on a single server are not disaster recovery.

## 6. Before live launch

- Replace demo menu items/prices and demo table labels.
- Add staff accounts with least privilege.
- Open table sessions and print the QR codes securely. Rotate any QR link that leaks.
- Test one order from QR to Kitchen, payment and invoice. Confirm Kitchen and Inventory on/off switches block their APIs, not just their tabs.
- Test that a customer cannot read another table guest's order history, access staff endpoints, or redeem loyalty points using an unverified phone number.
- Confirm GST and privacy compliance with qualified professionals.


## 7. Owner credentials and safe reset

- Owner → Settings contains separate Payment, Email/SMTP, SMS/WhatsApp and Domain sections. Secrets are encrypted with AES-256-GCM and are never sent back to the browser; saving/resetting requires the current owner password.
- `Reset to Default` on an integration removes only that section's dashboard overrides and falls back to deployment environment defaults. Payment reset also disables payment links. The Restaurant settings reset restores restaurant configuration defaults only; it does not delete orders, customers, invoices, staff, menu or inventory.
- A private `.zaika-secrets.key` file is created in the database directory with owner-only permissions. Keep it safe. Every database backup now includes a matching `.db.key` sidecar; preserve both files together when restoring or migrating, and protect off-site copies as sensitive secrets.
- Email and SMS/WhatsApp credential fields are a secure configuration vault in this release; outbound delivery requires the relevant provider workflow to be implemented before those credentials are used.
- Database path/connection settings are intentionally not editable from the web dashboard. This app uses local SQLite; changing its path requires a planned server-side migration.

## 8. New operations tools (v1.3)

- Run `npm install` after updating. The `qrcode` package is required for local branded QR generation. Then run `npm test`.
- Owner → Admin → Table QR codes: **View / Download QR** opens a branded print card; **Change QR** invalidates the previous link. Replace the physical QR card after rotation.
- Owner → Settings → Customer menu appearance: upload JPG/PNG/WebP up to 3.5 MB. The image is stored in `public/uploads`; persist and back up this directory.
- Kitchen → Print KOT opens a browser print ticket. For direct ESC/POS thermal printer integration, install/configure a compatible print bridge separately.
- Reports: record all expenses and set accurate ingredient cost per unit in Inventory. Estimated profit uses paid sales less processed refunds, recorded expenses and recipe-based ingredient consumption; incomplete entries make the estimate incomplete.
- Owner → Settings → Operations controls: enable/disable Kitchen and Inventory. These switches are enforced server-side; Inventory disabled means no recipe/stock APIs and no stock deduction, while Kitchen disabled blocks kitchen queue/status APIs.
- Most-sold items are calculated from confirmed paid orders (last 30 days, with all-time fallback) and appear in the customer menu, staff Floor/Kitchen views and manager/owner dashboard.
- QR customer loyalty linking/redemption is intentionally disabled until phone ownership verification (OTP) is implemented. Do not re-enable phone-based loyalty by trusting a typed phone number.

## 9. Security review (v1.3)

- Order tracking/invoice secrets are sent in `X-Order-Token`; new QR table secrets live in URL fragments and are sent in `X-Table-Token`. Old query-style QR links remain compatible temporarily, so rotate every table QR after deploying this release.
- Shared table-wide order history is disabled. A customer's history is limited to order tokens stored on their device.
- Kitchen order status transitions cannot skip or move backwards. Module switches are enforced by server APIs.
- The automated security smoke test covers staff role denials, feature toggles, customer order privacy, QR rotation, order-token headers, bestseller data and billing. This is not an independent penetration test. MFA, shared/distributed rate limiting and off-site monitoring still require production work.

## Loyalty phone verification status (latest security update)

Public QR guest orders do not link a typed phone number to a CRM customer. Public loyalty redemption is disabled until OTP phone ownership verification is implemented and tested end-to-end. Do not follow older instructions that describe entering a phone number at QR order time or approving a guest redemption request; those flows have been intentionally disabled for security.

## Required Render secret for the private admin URL

Add `ADMIN_PATH_TOKEN` in Render → Environment. Generate a fresh value locally with `openssl rand -hex 32` and paste it into Render. Never put this value in GitHub, customer QR codes, screenshots, or public messages. The admin URL becomes `https://YOUR-DOMAIN/admin/<that-token>`. The URL secrecy is defense-in-depth only; a valid admin login and server-side permissions are still required.

## 10. December 8 security note

- Public home routes open the customer menu and do not reveal the private admin URL.
- Set a fresh `ADMIN_PATH_TOKEN` in Render Environment and protect it as a secret. The login and server-side role checks remain mandatory.
- Guest QR orders do not link a typed mobile number to CRM records. Public loyalty redemption is disabled until OTP phone ownership verification is implemented.
- After deploying, rotate all printed table QR codes to retire legacy query-style QR links.
- Run `npm ci && npm test && npm audit` in a clean network-enabled environment before accepting live orders. The local review's dependency audit was not completed because the package registry timed out.
