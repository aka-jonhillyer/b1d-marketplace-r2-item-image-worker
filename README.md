#npm install
#npx wrangler login
#npx wrangler r2 bucket create b1d-system-files    # if needed
#npx wrangler queues create b1d-item-image-queue   # if needed
#npm run deploy

# B1D Marketplace R2 Item Image Worker

Cloudflare Worker that fetches item images from upstream URLs, stores them in R2, and serves public links via an R2.dev (or custom) domain.

**Components**

| Resource | Name | Purpose |
|----------|------|---------|
| Worker | `b1d-marketplace-r2-image-worker` | HTTP API + queue consumer |
| R2 bucket | `b1d-system-files` | Image storage (`item-images/{item-id}-{order-by}.ext`) |
| Queue | `b1d-item-image-queue` | Background image fetch and upload |

---

## Prerequisites

- [Node.js](https://nodejs.org/) 18+
- A Cloudflare account with Workers, R2, and Queues enabled
- Wrangler is installed as a **local** dev dependency — use `npx wrangler` or the npm scripts below (a global `wrangler` install is optional)

---

## First-time setup

Run these once per Cloudflare account / project.

### 1. Install dependencies

```powershell
npm install
```

### 2. Log in to Cloudflare

```powershell
npx wrangler login
```

Verify:

```powershell
npx wrangler whoami
```

### 3. Create the R2 bucket

Skip if the bucket already exists.

```powershell
npx wrangler r2 bucket create b1d-system-files
```

List buckets:

```powershell
npx wrangler r2 bucket list
```

### 4. Enable public access on the bucket

Images are served from R2 directly, not from the Worker.

1. Open the [Cloudflare dashboard](https://dash.cloudflare.com/) → **R2** → **b1d-system-files**
2. Go to **Settings** → **Public access**
3. Enable the **R2.dev subdomain** (or attach a custom domain)
4. Copy the public base URL (no trailing slash)

Update `R2_PUBLIC_URL` in `wrangler.toml` if the URL differs:

```toml
[vars]
R2_PUBLIC_URL = "https://pub-xxxxxxxx.r2.dev"
```

### 5. Create the queue

Skip if the queue already exists.

```powershell
npx wrangler queues create b1d-item-image-queue
```

List queues:

```powershell
npx wrangler queues list
```

---

## Configuration

Bindings and settings live in `wrangler.toml`:

| Setting | Value |
|---------|-------|
| Worker name | `b1d-marketplace-r2-image-worker` |
| R2 binding | `BUCKET` → `b1d-system-files` |
| Queue binding | `IMAGE_QUEUE` → `b1d-item-image-queue` |
| Public URL var | `R2_PUBLIC_URL` |
| Supabase secrets | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` |

### Supabase secrets

The Worker updates `itemimages.local_image_url` after each image is cached (or sets it to `No Image` when the upstream image is missing). Rows must already exist in `itemimages`; the worker updates only. Set these as Worker secrets:

```powershell
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
```

For local development, add the same values to `.dev.vars` (do not commit this file):

```
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key
```

Rows are matched on `itemid` and `orderby`.

After changing `wrangler.toml`, redeploy (see below).

---

## Local development

```powershell
npm run dev
```

Equivalent:

```powershell
npx wrangler dev
```

Typecheck:

```powershell
npm run typecheck
```

---

## Deploy to Cloudflare

Deploy the Worker and apply all bindings from `wrangler.toml`:

```powershell
npm run deploy
```

Equivalent:

```powershell
npx wrangler deploy
```

On success, Wrangler prints the live Worker URL, for example:

```
https://b1d-marketplace-r2-image-worker.<account>.workers.dev
```

### Deploy checklist

- [ ] `npx wrangler whoami` succeeds
- [ ] R2 bucket `b1d-system-files` exists
- [ ] Queue `b1d-item-image-queue` exists
- [ ] `R2_PUBLIC_URL` in `wrangler.toml` matches the bucket's public URL
- [ ] `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` secrets are set
- [ ] `npm run deploy` completes without errors

---

## API usage

Replace `<worker-url>` with your deployed Worker URL.

### Single item (GET)

```powershell
curl "<worker-url>/?item-id=123&order-by=1&source-image-url=https://example.com/image.jpg"
```

### Single item (POST JSON)

```powershell
curl -X POST "<worker-url>/" `
  -H "Content-Type: application/json" `
  -d '{"item-id":"123","order-by":"1","source-image-url":"https://example.com/image.jpg"}'
```

### Bulk enqueue (POST)

Up to 500 images per request. Each image requires `item-id`, `order-by`, and `source-image-url`.

```powershell
curl -X POST "<worker-url>/bulk" `
  -H "Content-Type: application/json" `
  -d '{"images":[{"item-id":"123","order-by":"1","source-image-url":"https://example.com/a.jpg"},{"item-id":"456","order-by":"2","source-image-url":"https://example.com/b.png"}]}'
```

### Response behaviour

| Situation | Status | Meaning |
|-----------|--------|---------|
| Image already in R2 | `200` (single) / `cached` (bulk) | Returns `url`, `key`, `content_type`, `size`; updates `itemimages.local_image_url` without re-fetching |
| Image queued for fetch | `202` | Worker will download and store it shortly |
| Missing or invalid source URL | `404` (single) / `no_image` (bulk) | Sets `local_image_url` to `No Image` |
| Invalid parameters | `400` | Error details in JSON body |

Cached images are served from `R2_PUBLIC_URL`, e.g.:

```
https://pub-xxxxxxxx.r2.dev/item-images/123-1.jpg
```

---

## Operations

### Live logs

```powershell
npx wrangler tail
```

### List stored images

```powershell
npx wrangler r2 object list b1d-system-files --prefix item-images/
```

### Delete the Worker (if needed)

```powershell
npx wrangler delete
```

---

## Troubleshooting

### `wrangler` is not recognized

Wrangler is a project dependency, not a global CLI. Prefix commands with `npx`:

```powershell
npx wrangler deploy
```

Or use npm scripts: `npm run dev`, `npm run deploy`.

### Queue does not exist

```powershell
npx wrangler queues create b1d-item-image-queue
```

### R2 bucket does not exist

```powershell
npx wrangler r2 bucket create b1d-system-files
```

### Images queue but never appear

- Confirm `R2_PUBLIC_URL` is set and matches the bucket's public access URL
- Check queue consumer logs: `npx wrangler tail`
- Verify the upstream `source-image-url` is reachable from Cloudflare

### Optional: install Wrangler globally

```powershell
npm install -g wrangler
```

This lets you run `wrangler` without `npx` in any directory.
