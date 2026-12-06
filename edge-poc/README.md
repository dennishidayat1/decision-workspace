# Marketplace HTTP Edge Function proof of concept

The `marketplace-http` function ports the existing Python scraper's embedded
JSON extraction for TikTok Shop and Shopee Indonesia. It accepts listing URLs
and HTTP short links that stay within the detected marketplace. The Indonesian
TikTok Shop storefront uses `vt.tokopedia.com` and `shop-id.tokopedia.com`.
Tokopedia listings are outside the allowlist.

The outbound client uses ordinary HTTPS and the public HTML the marketplace
returns. It uses no browser, marketplace credentials, impersonation, or retries.
A login page or a response without usable embedded product JSON fails cleanly.

## Run locally

From `edge-poc/`, using Deno 2:

```powershell
deno task check
deno task test
$env:MARKETPLACE_EDGE_API_KEY = [guid]::NewGuid().ToString('N')
deno task serve
```

Send a POST to `http://localhost:8000/marketplace-http` with an `X-API-Key`
header set to the same locally configured key and a JSON body like
`{"url":"https://s.shopee.co.id/your-short-link"}`. Missing or incorrect keys
return 401. A missing server key returns 503. Keep the key in the test
environment.

For a local Supabase CLI runtime, use `edge-poc/` as the project directory and
run `supabase functions serve marketplace-http --env-file <local-env-file>` with
a running local Supabase stack. The local environment file needs
`MARKETPLACE_EDGE_API_KEY`. The serve URL uses the gateway's
`/functions/v1/marketplace-http` path. Gateway JWT verification stays enabled.
Send an authenticated test session JWT in `Authorization: Bearer <token>` as
well as the separate `X-API-Key` header. Direct Deno serving exercises only the
function's API key because there is no Supabase gateway.

## Deploy to Supabase

Use Supabase CLI 2.39.2 in an authenticated PowerShell session. From the
Decision Workspace repository root, run:

```powershell
Set-Location -LiteralPath .\edge-poc
supabase functions deploy marketplace-http --project-ref odxyokdewpjptmdtzahu --use-api
supabase functions list --project-ref odxyokdewpjptmdtzahu --output json |
  Out-String |
  ConvertFrom-Json |
  Where-Object { $_.slug -eq 'marketplace-http' } |
  Select-Object slug, status, version, verify_jwt
```

Use `npx supabase@2.39.2` in place of `supabase` if you use the npm launcher.
The scoped deploy command targets only `marketplace-http`. Its configuration
sets `verify_jwt = true`. Keep this setting enabled and confirm the deployed
metadata reports `verify_jwt` as `True`.

Set `MARKETPLACE_EDGE_API_KEY` to a strong random value in the project's **Edge
Function Secrets** and keep a copy in your secret manager. This is the only
custom function secret. Deploying requires an authenticated CLI session.
Invoking the function requires a signed-in test user's access-token JWT in
`Authorization: Bearer <token>` and the configured key in `X-API-Key`. A missing
server key results in 503, and an absent or invalid invocation key results in
401 after JWT verification. Keep credential values out of Git and shell history.

The deployed endpoint is
`https://odxyokdewpjptmdtzahu.supabase.co/functions/v1/marketplace-http`. From
`edge-poc/`, rerun the production smoke test with masked prompts:

```powershell
& '.\benchmark-marketplace-http.ps1' | Format-Table -AutoSize
```

## Confirmed production results

The Supabase gateway rejected a missing JWT and a malformed JWT with HTTP 401
before reaching the handler. Supabase Auth verified the test user. The
authenticated benchmark used the same Indonesian TikTok Shop short link and
Shopee listing as the local POC.

| Marketplace | Worker           | HTTP | Fields |     Total |    Handler |
| ----------- | ---------------- | ---: | -----: | --------: | ---------: |
| TikTok Shop | W1 first request |  200 |    5/5 | 6348.2 ms | 3005.67 ms |
| TikTok Shop | W1 reused        |  200 |    5/5 | 1685.3 ms | 1514.19 ms |
| Shopee      | W2 first request |  502 |    0/3 |  617.8 ms |  307.92 ms |
| Shopee      | W1 reused        |  502 |    0/3 |  302.7 ms |   87.23 ms |

Total time is measured by the client through receipt of the response body.
Handler time is the function's own measurement. The first-request marker
identifies the first invocation seen by a worker, and total time also includes
network and gateway overhead. The Shopee attempts used different workers. These
are individual observations. There were no observed timeouts, and the benchmark
had no CPU or memory telemetry.

**Shopee limitation.** Both hosted requests returned `upstream_error` with a
null product. The local runtime also received a live response without usable
embedded product JSON. The saved Shopee product HTML passed extraction with
name, image, and description. Both price fields are deliberately null on
successful Shopee responses. The live failure leaves that success contract
unverified in production. The available production diagnostics do not identify
which page Shopee served.

## Response

`X-POC-Worker` identifies a worker instance. `X-POC-First-Request` flags its
first handler request so smoke tests can distinguish first and reused workers.

The JSON envelope matches the Render scraper. A Shopee success contains these
fields:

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

- `Server-Timing: scrape;dur=...` measures handler duration in milliseconds.
- `X-Extraction-Completeness` reports present fields out of five for TikTok Shop
  and three for Shopee. Both Shopee prices remain `null`.
- `X-Extraction-Fields` lists the fields found. Upstream failures return a null
  product with an error code and message.

The function checks every destination against an exact HTTPS hostname allowlist.
It handles redirects manually and rejects private, reserved and mixed
public/private DNS results. It dials the validated numeric IP while keeping the
original hostname for TLS verification and the HTTP Host header. The request has
an 18-second overall deadline, an 8-second per-hop deadline, a five-redirect
limit and a 4 MiB HTML cap.
