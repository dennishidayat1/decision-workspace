# Decision Workspace marketplace scraper

This standalone FastAPI service extracts public product details from TikTok Shop, Tokopedia, and Shopee Indonesia. It uses the POC's Scrapling selectors and JSON paths. All three marketplaces start with bounded, DNS-pinned HTTP.

Tokopedia accepts server-rendered listings, including a heading with explicit product price metadata. On small workers a script-only shell, recognized outage, listing timeout or stream reset allows two retries after 3 and 12 seconds. If both initial attempts failed at transport and the third returned the first script-only shell, the worker allows one final reload after 3 seconds. Each attempt validates the resolved URL and DNS again. The total deadline remains 60 seconds. Login pages, security checks, HTTP 403 and 429 stop extraction. Persistent shells return HTTP 502 and a final timeout returns 504.

Shopee can resolve a JavaScript share landing page with numeric seller and item IDs to the corresponding public listing. A matching public social card can supply a name and image when embedded state is absent. Promotional text is excluded. Generic pages with no product evidence still return 502.

Chromium fallback requires more than 512 MiB of free space under a detected cgroup v1 or v2 memory limit. With no visible limit the browser remains available locally and is disabled when `RENDER=true`. Set `TOKOPEDIA_HTTP_ONLY=1` to disable it explicitly, recommended on Render Free. Larger workers can render a shell or recover from a listing transport failure with Chromium. A recognized outage or unexpected browser closure then allows one HTTP reload.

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
docker run --rm --memory 512m --memory-swap 512m --cpus 0.1 -e SCRAPER_API_KEY -p 127.0.0.1:8000:8000 decision-workspace-scraper
```

The image honors `PORT` and runs a single worker as a non-root user. Only one scrape runs at a time. Chromium closes after each browser request and Tini reaps orphaned helpers. Images, fonts, media and stylesheets are skipped during rendering. The service never downloads product images for storage. Host egress, throttling and cold starts can differ on Render.

### Live local benchmarks

Build the image above, then use PowerShell from the repository root. The first command makes live marketplace requests in order in one worker with a generated disposable API key. The report includes status, fields, wall time, CPU seconds, stage memory sampled every 100 ms and at transitions, cumulative cgroup v2 peak, OOM kills and residual processes after two seconds. Use one label per container for independent kernel peaks. Additional labels include `trondheim-direct`, `elaris-id` and `hamata-direct`.

```powershell
$tests = (Resolve-Path 'scraper/tests').Path
docker run --rm --memory 512m --memory-swap 512m --cpus 0.1 --mount "type=bind,src=$tests,dst=/app/tests,readonly" -e PYTHONPATH=/app decision-workspace-scraper python tests/benchmark_live.py trondheim cartiera trondheim cartiera trondheim cartiera hamata elaris

# Offline browser cleanup check with enough memory to allow Chromium.
# The synthetic first request intentionally times out. The second must succeed.
docker run --rm --network none --memory 768m --memory-swap 768m --cpus 0.1 --mount "type=bind,src=$tests,dst=/app/tests,readonly" -e PYTHONPATH=/app decision-workspace-scraper python tests/benchmark_cleanup.py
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
