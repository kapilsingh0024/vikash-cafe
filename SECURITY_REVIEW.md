# Zaika Cafe — Security Review & Regression Report

**Review date:** 8 December 2026  
**Target:** `vikash-cafe-secure-private-admin.zip` (local source archive)  
**Method:** Four-role defensive review, source inspection, JavaScript syntax checks, and local HTTP/API regression tests against a temporary SQLite database.

## Review team (simulated specialist roles)

1. **Authentication & access-control reviewer** — admin route secrecy, login/session checks, staff role enforcement, unauthenticated dashboard access.
2. **QR/customer privacy reviewer** — table QR tokens, order bearer tokens, order history, guest identity claims, loyalty abuse.
3. **Application security reviewer** — input validation, HTML output escaping, HTTP security headers, CSRF checks, static-file exposure and path traversal.
4. **Reliability & deployment reviewer** — startup dependencies, Render environment requirements, persistent data, rate limits, backups and test reproducibility.

This is an authorized local review of the supplied project, not four real external hackers, a live production penetration test, or a certification.

## Findings and fixes applied

| ID | Severity | Finding | Fix |
|---|---|---|---|
| CAFE-01 | High | Guest QR order accepted an arbitrary typed phone number and linked it directly to an existing CRM customer. That could let a guest claim another person's customer identity and request a loyalty redemption. | Guest order creation no longer links phone numbers to CRM identities; phone input removed from QR order form; public redemption endpoint returns 403 until OTP ownership verification is implemented; order tracking no longer returns CRM phone details. |
| CAFE-02 | Medium | Public `/` and `/index.html` redirected to the private admin path, disclosing the supposedly unpredictable admin URL to anyone visiting the site root. | Both public routes now redirect to `/menu.html`; the admin path is not disclosed by public landing routes. |
| CAFE-03 | Low | Static import of `dotenv/config` prevented the server from starting if dependencies were incomplete during interrupted install/test setup. | dotenv loading is now optional at import time; production should still run `npm ci` so declared dependencies are installed. |

## Controls exercised

- Predictable `/admin` and `/admin/dashboard` paths return 404.
- Secret admin path returns login-only HTML without a valid session; dashboard markup is not sent to guests.
- Authenticated owner receives the dashboard; waiter/kitchen API permissions are checked server-side.
- Public root and `/index.html` do not disclose the secret admin path.
- `/dashboard.html`, database/key/backup paths and tested traversal-style paths are not served publicly.
- Security headers include CSP and `X-Frame-Options: DENY`.
- Table QR validation rejects an incorrect token; QR rotation invalidates the old token.
- Order tracking uses the order secret in `X-Order-Token`; query-string token access is rejected.
- Customer order creation uses server-side menu prices and creates a server-side 900-second timer.
- Guest-supplied phone numbers do not bind an order to a CRM customer; public loyalty redemption is denied until OTP is available.
- Existing smoke tests cover roles, module switches, order flow, payment/webhook behavior, refund idempotency, QR rotation, privacy, billing and backup generation.

## Test results

- `node --check server.js` — PASS
- `node --check public/app.js` — PASS
- `node --check public/menu.js` — PASS
- `node --check public/privacy.js` — PASS
- `node --check test/smoke.test.js` — PASS
- `npm test` — PASS (1 test suite, 1 passed, 0 failed; end-to-end smoke suite uses a temporary database)

The first test attempt failed because an interrupted `npm ci` left `dotenv/config` unavailable. The startup issue was fixed, then the full smoke suite passed. The package registry timed out during dependency installation, so a fresh clean-install verification and `npm audit` were not completed.

## Remaining risks / required before public production

1. **No MFA/passkeys.** Add MFA for owner accounts; use a unique strong password and rotate it if it has ever been shared.
2. **In-memory rate limits.** They reset on restart and are not shared across instances. Use a shared limiter (for example Redis) if scaling or running multiple instances.
3. **Legacy QR compatibility.** Old query-style table QR tokens are still temporarily accepted. Rotate every physical QR after deployment; then remove legacy query-token support in a later release.
4. **OTP not implemented.** Loyalty/CRM phone linking and public redemption remain disabled for guest QR orders until end-to-end phone verification exists.
5. **Render deployment not tested.** Set `ADMIN_PATH_TOKEN`, `COOKIE_SECURE=1`, `TRUST_PROXY=1`, HTTPS, persistent database/key/backup/upload storage, and keep all secrets out of GitHub.
6. **Dependency audit pending.** Run `npm ci`, `npm test`, and `npm audit` in a clean network-enabled environment before production.
7. **No live external scan.** No Render URL, production credentials, cloud configuration or live database was tested. Arrange an independent penetration test before handling significant customer volume or sensitive business data.

**Conclusion:** The listed code-level findings were fixed and the local end-to-end smoke test passes. This does not mean the system is unhackable or prove the live Render deployment is secure.
