# ORVIX PAY — Merchant Payment Gateway

ORVIX PAY is a Node.js/Express + Firebase Realtime Database merchant payment platform. It includes a merchant dashboard, hosted checkout, merchant wallet/ledger, withdrawals, live/test API keys, Fam integration hooks, admin tools and developer documentation.

## Included capabilities

- Merchant signup/login and session authentication.
- Merchant dashboard with payment links, order status, wallet and withdrawal requests.
- Separate `px_live_...` and `px_test_...` merchant API keys.
- Server-to-server API: `POST /api/v1/orders` and `GET /api/v1/orders/:id`.
- Hosted checkout and payment-provider verification flow.
- Merchant webhook delivery for success, failed and expired payment events, HMAC-SHA256 signatures, delivery history and manual retry.
- Admin dashboard APIs for merchant, order, wallet, withdrawal, theme, configuration and API-doc management.
- ORVIX PAY AI endpoints and configurable documentation/prompt content.

## Run locally

Requirements: Node.js 18 or newer and a Firebase Realtime Database service account.

```bash
npm install
npm start
```

## Required environment variables

- `FIREBASE_DB_URL`
- `FIREBASE_SERVICE_ACCOUNT` (JSON string or base64-encoded JSON)
- `TOKEN_SECRET` (at least 16 random characters; use a long random secret)
- `FAMAPI_KEY` (payment provider key; required for live provider orders)
- `FAMAPI_BASE` (optional; defaults to the provider URL configured in `server.js`)
- `PUBLIC_URL` (public checkout URL)
- `ALLOWED_ORIGINS` (comma-separated frontend origins)
- `ADMIN_USER` / `ADMIN_PASS` (first-run bootstrap only)
- `FAM_ACCOUNT_KEY` (optional; enables encrypted merchant Fam-account credentials)
- `GEMINI_API_KEY` (optional; enables live ORVIX PAY AI responses)

Never commit environment files, service-account JSON, provider keys, merchant API keys, or passwords to source control.

## API docs

Read [API_DOCUMENTATION.md](./API_DOCUMENTATION.md) for authentication, base URL, order creation, order status, webhooks, PHP and cURL examples, dashboard routes and production limitations.

## Important payment notes

- Merchant API calls must use `X-PayX-Key`; the `/api/v1` API does not use `Authorization: Bearer` for API-key authentication.
- The live API key can create real payment orders; the test key is for sandbox flows only.
- Never fulfil an order based only on a browser redirect. Verify status server-side or validate a signed webhook.
- The current backend has not been validated against a live Firebase/provider account in this build environment. Configure and test the provider's real payment, verification and settlement behavior before production use.
- Refunds, partial refunds, recurring billing and multi-provider routing are not implemented by the current route set.
