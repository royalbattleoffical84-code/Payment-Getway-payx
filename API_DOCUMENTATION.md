# ORVIX PAY API Documentation

This document describes the API routes present in this ORVIX PAY backend. Replace `https://YOUR-ORVIX-PAY-BACKEND` with the public URL of your deployed Node/Express backend (for example, your Render service URL).

> **Important:** Payment-provider credentials and ORVIX PAY API keys must stay on a trusted server. Never put them in public HTML, browser JavaScript, Android/iOS apps, or query strings. Use HTTPS in production.

## 1. Environments and authentication

ORVIX PAY issues two credentials to each merchant:

- `px_live_...` — live mode. Orders use the configured payment-provider integration and may involve real money.
- `px_test_...` — sandbox mode. Orders are marked `livemode: false`; test flows must never be used to fulfil a real purchase.

Send the key in this header on every merchant API request:

```http
X-PayX-Key: YOUR_ORVIX_PAY_API_KEY
Content-Type: application/json
```

The backend does **not** authenticate the merchant API with `Authorization: Bearer` for these `/api/v1` routes. The `X-PayX-Key` header is required.

## 2. Base URL and public configuration

```text
GET https://YOUR-ORVIX-PAY-BACKEND/health
GET https://YOUR-ORVIX-PAY-BACKEND/api/config/public
```

`/health` is a basic process health check. `/api/config/public` returns public site configuration; it does not return private provider keys.

## 3. Create a payment order

```http
POST /api/v1/orders
X-PayX-Key: YOUR_ORVIX_PAY_API_KEY
Content-Type: application/json
```

Request body:

```json
{
  "amount": 499,
  "reference": "INV-10025",
  "note": "Order payment",
  "redirectUrl": "https://merchant.example/payment-complete"
}
```

Fields:

- `amount` (number, required): amount in INR. It must be within the limits configured by the ORVIX PAY administrator.
- `reference` (string, optional): your invoice/order reference, up to 100 characters.
- `note` (string, optional): short payment description, up to 200 characters.
- `redirectUrl` (string, optional): HTTPS/HTTP URL to redirect the customer after checkout, if accepted by the backend URL validator.

Example response:

```json
{
  "success": true,
  "order": {
    "id": "PXABC23456789",
    "livemode": true,
    "amount": 499,
    "payableAmount": 501,
    "currency": "INR",
    "reference": "INV-10025",
    "status": "created",
    "createdAt": 1790000000000,
    "paidAt": null,
    "checkoutUrl": "https://YOUR-ORVIX-PAY-BACKEND/#/pay/PXABC23456789"
  }
}
```

`payableAmount` may include the service charge configured by the operator. Always display the amount returned by ORVIX PAY checkout and do not calculate the payable amount independently. Open `checkoutUrl` for the customer.

## 4. Check an order's status

```http
GET /api/v1/orders/PXABC23456789
X-PayX-Key: YOUR_ORVIX_PAY_API_KEY
```

Example response:

```json
{
  "success": true,
  "order": {
    "id": "PXABC23456789",
    "livemode": true,
    "amount": 499,
    "payableAmount": 501,
    "currency": "INR",
    "reference": "INV-10025",
    "status": "success",
    "createdAt": 1790000000000,
    "paidAt": 1790000008000,
    "checkoutUrl": "https://YOUR-ORVIX-PAY-BACKEND/#/pay/PXABC23456789"
  }
}
```

Possible order states in this build include `created`, `pending`, `success`, `failed`, and `expired`. Fulfil an order only after a server-side status check reports `success` or after validating a genuine signed success webhook. A browser redirect alone is not proof of payment.

## 5. Webhooks

Set your webhook endpoint in the merchant dashboard under **Account → Webhook URL**. ORVIX PAY sends JSON `POST` requests for final payment events:

- `payment.success`
- `payment.failed`
- `payment.expired`

Headers:

```http
Content-Type: application/json
X-PayX-Signature: <lowercase hex HMAC-SHA256>
X-PayX-Event: payment.success
X-PayX-Delivery: <delivery-id>
```

The signature is HMAC-SHA256 over the **exact raw request body bytes**. The key is the merchant's live API key for live orders or test API key for sandbox orders. Compare signatures using a constant-time comparison. Persist processed delivery/order IDs so repeated deliveries do not fulfil the same order twice.

Example Node.js / Express receiver:

```js
const express = require('express');
const crypto = require('crypto');
const app = express();

// Keep the raw bytes for signature verification.
app.post('/payx-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = String(req.get('X-PayX-Signature') || '');
  const event = String(req.get('X-PayX-Event') || '');
  const deliveryId = String(req.get('X-PayX-Delivery') || '');
  const rawBody = req.body;

  // Select the corresponding key from your secure server configuration.
  // Use your test key only for sandbox events and live key for live events.
  const isLive = event && JSON.parse(rawBody.toString('utf8')).livemode === true;
  const secret = isLive ? process.env.PAYX_LIVE_KEY : process.env.PAYX_TEST_KEY;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(signature, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);

  const payload = JSON.parse(rawBody.toString('utf8'));
  // TODO: record deliveryId/orderId idempotently in your database.
  // Fulfil only when payload.event === 'payment.success' and payload.status === 'success'.
  res.sendStatus(200);
});

app.listen(8080);
```

ORVIX PAY attempts delivery up to three times automatically. A merchant can inspect recent delivery attempts and retry a failed delivery from **Account → Webhook delivery history**. Return any `2xx` response after safely recording the event. Non-2xx responses and network failures are retried.

## 6. PHP quick start

```php
<?php
$baseUrl = 'https://YOUR-ORVIX-PAY-BACKEND';
$apiKey = getenv('PAYX_API_KEY'); // store in server environment, not source control

$payload = [
  'amount' => 499,
  'reference' => 'INV-' . bin2hex(random_bytes(5)),
  'note' => 'Order payment'
];

$ch = curl_init($baseUrl . '/api/v1/orders');
curl_setopt_array($ch, [
  CURLOPT_POST => true,
  CURLOPT_RETURNTRANSFER => true,
  CURLOPT_HTTPHEADER => [
    'Content-Type: application/json',
    'X-PayX-Key: ' . $apiKey
  ],
  CURLOPT_POSTFIELDS => json_encode($payload),
  CURLOPT_TIMEOUT => 20
]);
$response = curl_exec($ch);
if ($response === false) throw new RuntimeException(curl_error($ch));
$httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);
$data = json_decode($response, true);
if ($httpCode >= 200 && $httpCode < 300 && !empty($data['order']['checkoutUrl'])) {
  header('Location: ' . $data['order']['checkoutUrl']);
  exit;
}
http_response_code(502);
echo 'Unable to create payment order';
```

## 7. cURL examples

Create order:

```bash
curl -X POST 'https://YOUR-ORVIX-PAY-BACKEND/api/v1/orders' \
  -H 'X-PayX-Key: YOUR_ORVIX_PAY_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"amount":499,"reference":"INV-10025","note":"Order payment"}'
```

Check status:

```bash
curl 'https://YOUR-ORVIX-PAY-BACKEND/api/v1/orders/PXABC23456789' \
  -H 'X-PayX-Key: YOUR_ORVIX_PAY_API_KEY'
```

## 8. Merchant dashboard endpoints

These routes use the merchant session token (`Authorization: Bearer <session-token>`) created by ORVIX PAY login, not the API key:

- `GET /api/me` — merchant profile, recent orders, wallet ledger, withdrawals and webhook delivery history.
- `PUT /api/me` — update merchant name and webhook URL.
- `POST /api/me/apikey` — rotate the live key; send `{ "mode": "test" }` to rotate the test key.
- `GET /api/me/webhooks` — recent webhook delivery history.
- `POST /api/me/webhooks/{order_id}/retry` — retry a final order's webhook delivery.
- `POST /api/me/orders` — create a payment link from the dashboard.
- `POST /api/me/withdrawals` — request a wallet withdrawal.

## 9. Error format

Errors use this JSON structure:

```json
{
  "success": false,
  "error": {
    "code": "INVALID_API_KEY",
    "message": "Invalid API key."
  }
}
```

Handle non-2xx responses, validate the response schema, and log the ORVIX PAY error code without logging API keys or passwords.

## 10. Production checklist and current limitations

- Configure `TOKEN_SECRET`, Firebase service-account credentials, database URL, provider key, allowed origins, and public checkout URL as environment variables. Do not commit secrets.
- Use separate live and test keys. Test the complete flow before accepting live transactions.
- Confirm the configured provider account, settlement destination, fees, and webhook behavior with the provider/operator.
- This codebase has not been verified against a live Firebase project or live payment-provider account in this build environment. The presence of an endpoint or sample does not prove that live payment collection, settlement, or refunds are operational.
- Refund API, partial refunds, recurring billing, subscriptions, and multi-provider routing are not included in the current backend routes.
