# ORVIX PAY v2 changes (on top of your ORVIX PAY.zip)

## 1. Admin: UPI ID section removed
- "Payment UPI" card deleted from admin Settings (UI + saveUpi/clearUpi + config field).
- Customer pay page now shows QR only (no UPI ID text / Copy button). "Pay with UPI app" button stays.
- Server no longer overrides the UPI ID; it uses what the payment provider returns.

## 2. Merchant Fam connect -> no ORVIX PAY wallet credit
- Merchant panel > Account > "Fam account":
  1. "Connect Fam account" opens the FamApi connect widget (POST /api/v1/orders/connect-tokens).
  2. Merchant pastes the Connection ID (conn_...). Server verifies it with a Rs 1 test order, then saves it.
  3. "Disconnect" returns to normal ORVIX PAY wallet mode.
- When a merchant has a connection, new orders are created with that connectionId (payoutMode = "direct").
- On success: ORVIX PAY wallet balance is NOT credited. A ledger entry "Direct to Fam" (direction none) is written.
  Orders show "Settlement: Direct to your registered Fam account". Platform fee is 0 on direct orders.
- Webhooks still fire for direct payments.
- New endpoints: POST /api/me/fam/connect-link, POST /api/me/fam/connection, DELETE /api/me/fam/connection.

## Not verified live
- Nothing here was run against Firebase/FamApi (no network in the build sandbox). Syntax-checked only.
- FamApi docs do not say how the Connection ID is returned after the widget, so the merchant pastes it.

## 3. Service charge on payment links
- Amount below Rs 100: no extra. Rs 100 to 999: +Rs 2. Rs 1000 and above: +Rs 5 (100 -> 102, 1000 -> 1005).
- The customer pays the higher amount (QR, UPI link and pay page show it, with "Includes Rs X service charge").
- The merchant's wallet is credited the original amount; the extra is the gateway's charge.
- Not applied to direct orders (merchant connected their own Fam account), since that money goes to the merchant, not ORVIX PAY.
- Payment is verified against the higher amount.

## 4. Webhook delivery observability and retry (advanced upgrade)
- Webhooks now include `X-PayX-Event` and `X-PayX-Delivery` headers in addition to `X-PayX-Signature`.
- Delivery attempts are recorded per merchant with event, order ID, HTTP status/error, timestamps and final delivery status.
- Final `payment.success`, `payment.failed` and `payment.expired` events are dispatched.
- Merchant dashboard API includes recent webhook delivery history.
- Added `GET /api/me/webhooks` and `POST /api/me/webhooks/:orderId/retry` with merchant ownership checks and rate limiting.
- Merchant account UI displays webhook delivery history and exposes a retry action for failed deliveries.
- Developer Centre now shows separate live and test keys and supports rotating either key.
- Corrected Developer Centre authentication examples to use the backend's actual `X-PayX-Key` header.
- Added `API_DOCUMENTATION.md` with current endpoint contracts and PHP/cURL/webhook examples.

## Validation note
- Backend JavaScript syntax and the merchant dashboard inline JavaScript were syntax-checked after these changes.
- Live Firebase, provider payment verification, and webhook delivery were not testable in this offline build environment. Do not treat syntax checks as live payment certification.
