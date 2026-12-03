ORVIX PAY Professional Upgrade — API Docs, ORVIX PAY AI and Premium Plan

Files:
- index-backend-connected.html: merchant/user panel with Developer Centre, endpoint guide, PHP server-to-server order example, hosted checkout/QR flow, API documentation, searchable copy-ready AI prompt library, ORVIX PAY AI helper, and Premium membership plan card.
- admin-backend-connected.html: admin panel with API docs CRUD, AI prompt CRUD, ORVIX PAY AI enable/welcome-message controls, and Premium plan settings (enable/disable, price, duration, description, three benefits).
- server.js: backend with /api/docs, /api/ai/prompts, protected admin management endpoints, and validated persistence/public exposure of ORVIX PAY AI and Premium display settings.

Theme: retains the existing ORVIX PAY navy/blue/cyan theme; the new features follow that visual system.

Deployment:
1. Back up your current files first.
2. Deploy server.js to your trusted backend host. Install dependencies using your existing package.json/lockfile and configure Firebase plus FAM/payment secrets as server environment variables.
3. Deploy both HTML files to your static host and set the correct backend API base URL in the frontend configuration if your deployment requires it.
4. Sign in to Admin > Settings to configure the ORVIX PAY AI welcome message and Premium price/duration/benefits. API docs and prompt library are managed in Admin > API Docs / Settings.
5. Test in a staging environment before launch.

Important limits/security:
- ORVIX PAY AI in this package is a built-in guided FAQ helper with curated answers, not a live generative AI model. A live model requires a configured AI provider and secure backend endpoint.
- Premium plan settings are displayed and configurable, but this UI does not collect membership payments or securely activate a subscription. Verify payment and implement a trusted admin/backend activation workflow before selling memberships.
- The API example uses POST /api/v1/orders with X-PayX-Key and returns a hosted checkoutUrl. Replace YOUR-ORVIX-PAY-DOMAIN with your deployed backend domain. The hosted checkout handles payment instructions/QR where supported; this sample does not create a standalone QR itself.
- Never embed API secrets in public HTML, browser JavaScript, mobile apps, query strings, or the AI assistant. Verify payment status server-side and validate webhook signatures before fulfilment.


NAVIGATION / UI UPDATE
- Admin panel navigation is now a top-left three-line hamburger that opens a full-height left drawer. The old bottom row of six admin buttons is removed.
- Merchant/user panel has its own refreshed responsive layout: sticky top header, horizontally scrollable labeled navigation chips, and better spacing on mobile/desktop.

FIREBASE REALTIME DATABASE RULES
- See database.rules.json. This backend uses the Firebase Admin SDK with a service-account credential, which bypasses Realtime Database client rules. The frontend should call the ORVIX PAY backend API rather than connect directly to the database. Therefore the recommended production rules deny all direct client reads/writes. This protects user credentials, payment orders, API key mappings, wallet ledger, admin settings, Premium config and AI prompts. Do not replace this with public read/write rules.
- Firebase Console > Realtime Database > Rules > paste database.rules.json > Publish. Back up existing rules first. Admin SDK backend operations continue to work with these rules.

GEMINI LIVE ORVIX PAY AI
- Added POST /api/ai/chat. The browser calls the backend; the Gemini API key stays on the server. If the key is absent or the model fails, the UI falls back to the built-in FAQ responses.
- Add GEMINI_API_KEY and GEMINI_MODEL in the backend host's Environment / Variables page. Never add the Gemini key to either HTML file, Firebase config, a public .env file, or a Git repository.
- Required existing variables: FIREBASE_DB_URL, FIREBASE_SERVICE_ACCOUNT, TOKEN_SECRET (16+ chars; use a strong random value), FAMAPI_KEY for payments. Also configure PUBLIC_URL and ALLOWED_ORIGINS for your deployment. A sample is in .env.example; do not upload real secrets in that file.
- Gemini API key: create/manage it in Google AI Studio, restrict it to the Gemini/Generative Language API where supported, and rotate it if exposed. Set usage limits/monitor usage.
- The AI endpoint has a basic per-IP rate limit; add a stronger edge/server rate limiter for production and monitor API usage.

DEPLOYMENT NOTES
1. Deploy the updated server.js to the backend host and set the environment variables above. Restart/redeploy the backend after adding variables.
2. Upload updated index-backend-connected.html and admin-backend-connected.html to your frontend host. Keep the existing API base URL pointed at your real backend.
3. Apply database.rules.json in Firebase Realtime Database Rules. This app's backend Admin SDK uses the service account and is not blocked by client rules.
4. Test admin drawer links, user navigation, API docs, prompt copy buttons, Gemini chat, login, payment status and webhook handling on staging before production.

IMPORTANT
- Premium settings currently configure the offer display; they do not by themselves collect Premium payment or securely activate a subscription. Do not advertise a membership as paid/active until a trusted backend verifies payment and applies activation.
- Gemini answers are informational. Never use AI output as payment proof.


=====================================================================
MERCHANT FAM ACCOUNTS (new)
=====================================================================
Merchants can connect their OWN Fam account (Account tab > "Connect your Fam account").
After that, every order they create (dashboard link or POST /api/v1/orders, from any website)
shows THEIR Fam UPI ID. The customer pays them directly and enters the UTR on the hosted
checkout page; ORVIX PAY confirms it from the Fam e-mail in THAT merchant's Gmail only.

Setup
1) npm i imapflow mailparser
2) New env var:  FAM_ACCOUNT_KEY = 40+ random characters (encrypts Gmail App Passwords, AES-256-GCM).
   Keep it secret and never change it (changing it makes saved accounts unreadable; merchants must reconnect).
3) New file famMail.js must sit next to server.js. Run its unit tests:  node famMail.test.js
4) Merchant needs: Gmail with 2-Step Verification ON, IMAP enabled, a 16-letter App Password,
   and their Fam UPI ID. Recommend a Gmail used only for Fam.

Behaviour
- Direct orders are NOT credited to the ORVIX PAY wallet and carry no platform fee (the money is already
  in the merchant's Fam account). Merchants without a connected account keep the old FamApi + wallet flow.
- Verification rules: Gmail-verified (DKIM/SPF) Fam sender, UTR + exact amount match, payment time after
  the QR was created and before the UTR was submitted, one UTR can only ever pay one order.
- Connect/disconnect is blocked while payments are in progress. If a merchant's Gmail login breaks
  they see a warning in Account and new orders pause until it recovers or they reconnect.
- Webhooks (payment.success) fire exactly as before.
- Admin can still force an order with Orders > mark success.

New database paths: famAccounts/{merchantId} (secret), famIndex/*, utrIndex/*, verifyQueue/*
(database.rules.json already denies all direct client access).


=====================================================================
PAYABLE AMOUNT (service charge tiers)
=====================================================================
The customer pays the order amount + a service charge (thresholds are inclusive):
  Below Rs 100        -> no extra            (Rs 99   -> Rs 99)
  Rs 100 to Rs 999    -> + Rs 2              (Rs 100  -> Rs 102, Rs 999 -> Rs 1001)
  Rs 1000 and above   -> + Rs 5              (Rs 1000 -> Rs 1005)
env (all optional): PAY_EXTRA=2  PAY_EXTRA_FROM=100  PAY_EXTRA2=5  PAY_EXTRA2_FROM=1000
Set PAY_EXTRA=0 and PAY_EXTRA2=0 to turn the service charge off. (Old PAY_EXTRA_ABOVE is no longer used.)
- Merchant dashboards, wallet credit, fee % and webhooks keep using the ORIGINAL order amount.
- POST /api/v1/orders returns amount (original) and payableAmount (what the customer pays).
- Checkout shows the total plus "Order Rs X + Rs N service charge" when it applies.
- Direct Fam orders are verified against the payable amount.
- The Fam unlock fee order is never charged a service charge.

=====================================================================
ORVIX PAY AI (Gemini) - fixed
=====================================================================
- Needs env GEMINI_API_KEY (Google AI Studio). GEMINI_MODEL is optional; if that model is unavailable the server
  automatically tries gemini-2.5-flash, gemini-2.0-flash, gemini-flash-latest.
- The assistant now knows the real ORVIX PAY API (X-PayX-Key, /api/v1/orders, webhooks, test mode, service charge, Fam unlock)
  and keeps a short chat memory.
- Admin > Settings > "Test ORVIX PAY AI connection" shows the exact reason if it fails (key missing/rejected, quota, model).
- If live AI fails, the chat shows the built-in answer with a small "live AI unavailable" note instead of failing silently.

=====================================================================
TEST & LIVE MODE (like ZapUPI)
=====================================================================
Every merchant has two API keys (Developer Centre > API keys):
  px_live_...  real payments          px_test_...  sandbox, no real money
Same endpoints, same header (X-PayX-Key). The key decides the mode.
- Test orders: response has livemode:false; the checkout page shows "TEST MODE" with
  [Simulate successful payment] / [Simulate failed payment] buttons. No UPI, no Gmail, no wallet credit,
  no fee, not counted in dashboard stats (they show a TEST badge).
- Test webhooks fire like real ones with  "livemode": false  and are signed (HMAC-SHA256) with the TEST key.
  Live webhooks now also carry "livemode": true.
- Keys can be regenerated separately. Existing merchants get a test key automatically on next dashboard load.
- Orders created from the dashboard (payment links) are always live.

=====================================================================
FAM ACCOUNT FEATURE IS LOCKED (one-time unlock fee)
=====================================================================
"Connect your Fam account" is locked for every merchant until they pay a ONE-TIME unlock fee.
- Admin sets the fee: Admin > Settings > "Fam account unlock" (default Rs 99; 0 = free for everyone).
- Merchant taps "Unlock for Rs X" > pays on the normal ORVIX PAY checkout (through your platform FamApi account)
  > the feature unlocks automatically after payment. The fee is NOT credited to their wallet.
- Admin can also unlock / lock a single merchant from the merchant's profile (e.g. after a manual payment).
- Locked merchants keep using the normal gateway + wallet flow. Merchants who already connected a Fam account
  before the lock existed must be unlocked by admin (or pay the fee), otherwise their orders use the gateway flow.
- The unlock order appears in Admin > Orders as "ORVIX PAY - Fam account unlock".

=====================================================================
APPEARANCE: THEMES + PAYMENT PAGE CUSTOMISATION (admin)
=====================================================================
Admin > Settings > Appearance > "Customize appearance" (with live preview).
HOME PAGE (merchant panel) and PAYMENT PAGE each have their own:
  - Theme: Clean Light (default), Midnight Blue, Emerald Night, Royal Purple, Sunset Glow, Ocean Breeze
  - Accent colour (any colour; text colour on buttons adapts automatically)
  - Corners: Sharp / Rounded / Extra round
PAYMENT PAGE extras: brand name, logo (https URL), headline, tagline, pay-button text, success message,
  footer text, and switches for: countdown timer, UPI app buttons (GPay / PhonePe / Paytm / BHIM),
  "Secure UPI payment" badge, "Secured by" line.
The saved look applies to every merchant and every customer checkout on their next page load
(the panel caches the last theme so there is no flash). API: PUT /api/admin/theme (admin only);
public read: GET /api/config/public -> config.theme. Saving normal gateway settings never wipes the theme.

MERCHANT PANEL: TEST / LIVE SWITCH
A LIVE / TEST pill in the top bar (like ZapUPI). TEST mode shows only test payments, creates dashboard
payment links as sandbox orders (checkout shows the Simulate buttons) and never counts in live stats.

Tests: node famMail.test.js   node theme.test.js   (server integration test needs stubs, see it.test.js)
