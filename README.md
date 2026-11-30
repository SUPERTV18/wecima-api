# WeCima API on Cloudflare Workers

This project converts the local Python HTTP server into a Cloudflare Worker API.
The original HTML player is intentionally not hosted here: the goal is to provide
stable API endpoints and direct playback URLs for an existing Super TV player.

## Endpoints

- `GET /health`
- `GET /api/categories`
- `GET /api/posts?page=1`
- `GET /api/posts?search=اسم`
- `GET /api/posts?category=slug`
- `GET /api/movie/{id}` -> movie metadata plus `play_url`
- `GET /api/series/{id}` -> series metadata plus seasons
- `GET /api/episodes?season_slug={slug}` -> episodes
- `GET /api/episode/{id}` -> episode metadata plus `play_url`
- `GET /play/movie/{id}` -> HTTP 302 to a signed proxy playback URL
- `GET /play/episode/{realid}` -> HTTP 302 to a signed proxy playback URL

Use `play_url` from the JSON response as the URL in the Super TV player.
The `/play/...` route redirects to a short-lived signed proxy URL; it is not JSON.

## Required Cloudflare secrets

Set these Worker secrets (do not commit them to GitHub):

- `API_APP_KEY`
- `API_APP_SIG`
- `API_APP_CHK`
- `API_DEVICE_ID`
- `PROXY_SECRET` (a long random secret, at least 32 characters)

Optional variables are in `wrangler.toml`:

- `API_USER_AGENT`
- `API_DEVICE_NAME`
- `PUBLIC_BASE_URL` (replace the example with the deployed Worker URL)

The API header values are intentionally not copied into this repository from the
uploaded Python script. Enter them as Cloudflare secrets after verifying you are
authorized to use the upstream API.

## Deploy manually

1. Install Node.js 22 and Wrangler.
2. Run `npx wrangler login`.
3. Add secrets:
   ```sh
   npx wrangler secret put API_APP_KEY
   npx wrangler secret put API_APP_SIG
   npx wrangler secret put API_APP_CHK
   npx wrangler secret put API_DEVICE_ID
   npx wrangler secret put PROXY_SECRET
   ```
4. Edit `PUBLIC_BASE_URL` in `wrangler.toml`.
5. Run `npx wrangler deploy`.

## Deploy from GitHub

Add these GitHub repository Actions secrets:

- `CLOUDFLARE_API_TOKEN` with permission to edit Workers
- `CLOUDFLARE_ACCOUNT_ID`

Then add the upstream API secrets to the Worker using the Wrangler commands above.
Every push to `main` deploys the Worker.

## Important integration notes

- `/api/movie/{id}` and `/api/episode/{id}` return JSON. Read `play_url` and
  place that URL into the film/episode source field in your Super TV admin.
- `/play/...` is the direct playback endpoint. It redirects to a signed proxy URL.
- Proxy tokens expire after one hour. The `/play/...` URL itself is stable and can
  be stored in the library; it creates a fresh playback token each time it is opened.
- HLS manifests are rewritten so child playlists, segments and URI-based keys are
  also passed through the proxy.
- Byte Range requests are forwarded for MP4 and other byte-stream responses.
- The proxy token prevents arbitrary unauthenticated users from turning this
  Worker into a general-purpose open proxy.
- Cloudflare Workers are not a general-purpose 24/7 media relay. Streaming limits,
  source host restrictions, upstream anti-bot rules, and terms of service may affect
  playback. Test with a source you are authorized to access.
