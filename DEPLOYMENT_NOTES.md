# ORVIX PAY upgrade deployment notes

## Files in this package

- `server.js`, `famMail.js`: Node.js backend and payment/account logic.
- `public/index.html`: updated merchant dashboard / checkout frontend.
- `public/admin.html`: admin frontend supplied with the project.
- `API_DOCUMENTATION.md`: merchant API and webhook guide.

## Deploy backend on Render

1. Upload/push this complete project folder to the connected Git repository.
2. Set the Render service root directory to `My-Getway--main` if the repository contains a parent folder.
3. Build command: `npm install`
4. Start command: `npm start`
5. Configure all required environment variables from `README.md` in Render → Environment. Never paste secret values into chat or commit them to Git.
6. Deploy and check `https://YOUR-RENDER-SERVICE/health` returns `{ "ok": true, ... }`.
7. Check `https://YOUR-RENDER-SERVICE/` loads the merchant frontend and `/admin` loads the admin frontend.

## If hosting the frontends separately

The merchant HTML currently contains the backend base URL constant:

```js
const API = 'https://my-getway.onrender.com';
```

If your backend has a different Render URL, change that constant in both the merchant and admin HTML files before uploading them to static hosting. Keep the backend URL without a trailing slash.

## Firebase and provider checks

- Confirm the Firebase service account can read/write the Realtime Database.
- Apply the Firebase rules supplied by your project, if applicable.
- Confirm the live provider key and provider base URL with the provider.
- Test checkout and verification with a provider-approved test environment first. A healthy `/health` response does not prove the provider or settlement flow is working.
- Configure a public HTTPS webhook URL and verify signed test events before switching to live.
