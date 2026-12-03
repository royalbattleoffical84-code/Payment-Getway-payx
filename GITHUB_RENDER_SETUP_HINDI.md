# ORVIX PAY — GitHub + Render setup (Hindi)

## GitHub par upload
1. ZIP extract karein. `orvix-pay-backend` folder ke andar ye files honi chahiye: `server.js`, `famMail.js`, `package.json`, `public/`, README files, aur docs.
2. GitHub par New repository banayein, naam `orvix-pay-backend` rakh sakte hain.
3. Extracted folder ke andar ki saari files/folders repository ke ROOT mein upload karein. Sirf ZIP ko repository mein upload karna deployment nahi hai.
4. `.env` ya Firebase service-account JSON kabhi upload na karein. `.gitignore` secrets ko ignore karta hai. `.env.example` mein sirf blank placeholders hain.

## Render par deploy
1. Render → New → Web Service → GitHub repository connect karein.
2. Root Directory blank chhodein agar files repository root mein hain.
3. Runtime: Node. Build Command: `npm install`. Start Command: `npm start`.
4. Render → Environment mein `README.md` ki Required environment variables add karein. Firebase service account JSON ko `FIREBASE_SERVICE_ACCOUNT` ke roop mein one-line JSON ya base64 JSON dein. Secrets ko chat/GitHub mein share na karein.
5. `PUBLIC_URL` mein Render backend URL dein. `ALLOWED_ORIGINS` mein frontend origin(s) comma-separated dein. `TOKEN_SECRET` aur `FAM_ACCOUNT_KEY` strong random secrets hon; `FAM_ACCOUNT_KEY` baad mein badalne se saved merchant Fam credentials unreadable ho sakte hain.
6. Deploy complete hone par `https://YOUR-SERVICE.onrender.com/health` kholein. `{ "ok": true }` jaisa response aana chahiye.
7. `https://YOUR-SERVICE.onrender.com/` merchant frontend aur `/admin` admin frontend ke liye check karein.

## Zaroori safety
- `FIREBASE_SERVICE_ACCOUNT`, `FAMAPI_KEY`, `GEMINI_API_KEY`, `TOKEN_SECRET`, `FAM_ACCOUNT_KEY`, admin password ya merchant keys GitHub par kabhi commit na karein.
- Live payment use karne se pehle Firebase aur payment provider ke test credentials ke saath checkout, payment verification, webhook aur settlement independently test karein.
- Health endpoint successful hona real payment verification ka proof nahi hai.
