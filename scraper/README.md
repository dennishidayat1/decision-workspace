# Decision Workspace marketplace scraper

This standalone FastAPI service extracts public product details from TikTok Shop, Tokopedia, and Shopee Indonesia. It uses the POC's Scrapling selectors and JSON paths. All three marketplaces start with bounded, DNS-pinned HTTP. Tokopedia uses Chromium for a script-only shell or a listing transport timeout or stream reset. A recognized temporary outage or unexpected browser closure allows one HTTP reload within the same request deadline.

## Run locally

From `scraper/`, use Python 3.12:

```powershell
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt
.venv/Scripts/python -m patchright install --no-shell chromium
$env:SCRAPER_API_KEY = .venv/Scripts/python -c 'import secrets; print(secrets.token_urlsafe(32))'
.venv/Scripts/python -m uvicorn main:app
```

To run the tests, install `requirements-dev.txt` and run `python -m unittest discover -s tests -v` from `scraper/` with the virtual environment active.

From the repository root, set `SCRAPER_API_KEY` in your shell and run the Docker image with Render-like limits:

```sh
docker build -t decision-workspace-scraper scraper
docker run --rm --init --memory 512m --memory-swap 512m --cpus 0.15 -e SCRAPER_API_KEY -p 127.0.0.1:8000:8000 decision-workspace-scraper
```

The image honors `PORT` and runs a single worker as a non-root user. Only one scrape runs at a time. Chromium closes after each Tokopedia request, and images, fonts, media and stylesheets are skipped during rendering. The service never downloads product images for storage. Constrained Docker timings and memory are useful local estimates. Host egress, throttling and cold starts can differ on Render.

### Live local benchmarks

Build the image above, then use PowerShell from the repository root. Each case runs a fresh local container with a generated, disposable API key. It makes live marketplace requests. The report includes HTTP status, available fields, wall time, request CPU seconds, cgroup v2 peak memory and OOM kills. The two Elaris URLs identify one listing, as do the two Hamata URLs.

```powershell
$benchmark = (Resolve-Path 'scraper/tests/benchmark_live.py').Path
foreach ($listing in 'trondheim','cartiera','elaris','elaris-id','hamata','hamata-direct') {
    docker run --rm --init --memory 512m --memory-swap 512m --cpus 0.15 --mount "type=bind,src=$benchmark,dst=/app/benchmark_live.py,readonly" decision-workspace-scraper python benchmark_live.py $listing
}
```

## Deploy to Render Free

After deployment is approved, review `git status --short --untracked-files=all` and `git add --dry-run -- scraper/` from the repo root. Stage only the reviewed scraper files, inspect `git diff --cached --name-only`, and commit and push the scraper to the approved branch. Render builds from the remote repository.

In the Render Dashboard, choose **New → Web Service**, select **Git Provider**, and connect `dennishidayat1/decision-workspace`. Create a separate service with these values:

| Dashboard setting | Value |
| --- | --- |
| Name | `decision-workspace-scraper` |
| Language / Runtime | Docker |
| Branch | `main`, or the approved branch containing `scraper/` |
| Region | Singapore, if available |
| Root Directory | `scraper` |
| Instance Type | Free |
| Dockerfile Path | `./Dockerfile` |
| Docker Build Context Directory | `.` |
| Docker Command | Leave blank to use the Dockerfile's `CMD` |
| Health Check Path | `/health` |
| Auto-Deploy | Off |

Docker paths are relative to the root directory. The resulting Dockerfile is `scraper/Dockerfile`, and the build context is `scraper/`. See [Render monorepo settings](https://render.com/docs/monorepo-support#root-relative-settings).

Under **Environment Variables**, add `SCRAPER_API_KEY` with a randomly generated secret. This is the only value you need to supply. Keep the same value in your server-side caller's secret store. Render supplies `PORT` (default `10000`) at runtime, so leave the dashboard override unset. The existing Docker command binds to `0.0.0.0:$PORT`. See [Render port binding](https://render.com/docs/web-services#port-binding).

1. Click **Deploy Web Service** to start the initial deployment. Wait for the build and health check to pass.
2. Open `https://<assigned-service-host>/health` and confirm HTTP 200 with `{"status":"ok"}`. This check verifies the web process without Chromium or marketplace traffic.
3. Send `POST /scrape` with a valid JSON body and no key and confirm HTTP 401. Then send a known product URL with the `X-API-Key` header and confirm HTTP 200 and the expected fields. Start with TikTok Shop or Shopee, then check Tokopedia separately for browser timing and memory. HTTP 503 on a well-formed scrape request indicates the service key is unset or blank.
4. For later releases, use **Manual Deploy → Deploy latest commit** after the approved revision reaches the linked branch.

## API

`GET /health` is public, even when the key is unconfigured. Swagger UI is available at `/docs`.

Send `POST /scrape` with the configured `SCRAPER_API_KEY` value in the `X-API-Key` header and JSON such as `{"url":"https://tk.tokopedia.com/your-short-link/"}`. Use a randomly generated key and send it over HTTPS outside local development. Keep it in your environment or secret manager. Missing or invalid keys return 401. An unset, empty, or whitespace-only configuration returns 503 for scrape requests.

Supported HTTPS short links include TikTok's `vt.tiktok.com` and `vm.tiktok.com`, Indonesian TikTok Shop's `vt.tokopedia.com`, Tokopedia's `tk.tokopedia.com`, and Shopee's `s.shopee.co.id` and `shp.ee` when they resolve to an Indonesian listing.

```json
{
  "marketplace": "shopee",
  "url": "https://shopee.co.id/example-i.123.456",
  "product": {
    "name": "Example product",
    "price": null,
    "original_price": null,
    "image": "https://down-id.img.susercontent.com/file/example",
    "description": "Example description"
  },
  "error": null
}
```

Prices are strings when available. Shopee accepts explicitly denominated IDR product metadata or a matching public Product and Offer. Ambiguous embedded amounts and unavailable fields return `null`. The tested Elaris listing supplied neither price. A page must contain a product name to succeed. Errors use the same envelope with a null product and an error object containing `code` and `message`. HTTP status codes are 400 for disallowed URLs, 422 for invalid JSON input, 429 when busy, 502 for unusable upstream responses, and 504 for timeouts.

Product links and HTTP redirects go through an exact hostname allowlist and must stay within the detected marketplace. HTTP and browser connections pin the public DNS addresses they validate. Chromium uses a loopback CONNECT proxy restricted to HTTPS on Tokopedia domains and its static CDN.
