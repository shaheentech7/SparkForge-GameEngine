# SparkForge — 2D & 3D Game Maker

Build 2D and 3D games in the browser. React + Vite + Three.js, with Firebase (sign-in / cloud sync) and an optional Gemini-powered AI helper.

## Deploy to Netlify (via GitHub)

1. Push this project to your GitHub repository.
2. In Netlify: **Add new site → Import an existing project → GitHub**, pick the repo.
   Build settings are read from `netlify.toml` (build `npm run build`, publish `dist`, functions `netlify/functions`).
3. **Site configuration → Environment variables**, add:
   - `GEMINI_API_KEY` — your key from https://aistudio.google.com/apikey (needed only for the AI features)
   - `GEMINI_MODEL` — optional, overrides the default model name
4. Deploy. Without a key the site still works; the AI buttons simply show "AI is off".
5. **Firestore rules:** the community features need the rules in `firestore.rules`. In the Firebase console open **Firestore Database → Rules**, paste the file's contents and publish (or run `firebase deploy --only firestore:rules`).
6. **Sign-in:** in the Firebase console go to **Authentication → Settings → Authorized domains** and add your Netlify domain (for example `your-site.netlify.app`, plus any custom domain). Without this, Google sign-in fails on the live site.

## Run locally

```bash
npm install
cp .env.example .env.local   # then put your real GEMINI_API_KEY in it
npm run dev                  # http://localhost:3000 (uses server.ts for the /api/ai routes)
```

## Notes

- `server.ts` is only for local development. On Netlify the same `/api/ai/*` routes are served by `netlify/functions/ai.mjs`, so the API key stays on the server.
- Never commit a real `.env` file; `.gitignore` already excludes it.
