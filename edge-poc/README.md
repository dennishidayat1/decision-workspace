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

## Workspace marketplace integration

`workspace-marketplace` is a separate authenticated Edge Function for the Angular Supabase adapter. It validates the caller through Supabase Auth and forwards TikTok Shop to `marketplace-http`. On the local marketplace reliability branch it sends Tokopedia and Shopee to the Render Scrapling service. Shopee falls back to `manual_entry_required` when extraction fails. The original `marketplace-http` POC results above describe its own HTTP transport. See the [isolated trial results](../docs/cutover-marketplace-progress.md) for the current validation status.

The function uses the Supabase runtime values `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`. Configure these additional server-side values when the environment is ready.

| Variable | Purpose |
| --- | --- |
| `MARKETPLACE_EDGE_API_KEY` | Key expected by the existing TikTok Shop Edge Function |
| `SCRAPER_API_KEY` | Key expected by the Render Scrapling service |
| `MARKETPLACE_SCRAPER_URL` | Optional trusted full scraper endpoint, defaulting to the existing Render `/scrape` URL |
| `WORKSPACE_MARKETPLACE_ORIGINS` | Comma-separated browser origins allowed to call this function |
| `WORKSPACE_PUBLIC_SUPABASE_URL` | Browser-visible project URL if different from the internal runtime URL. Use `http://127.0.0.1:55421` for the documented Angular local preset. |

Use the existing public `marketplace-images` bucket. Uploads go under unique `imports/` object names. The preview still works with an approved CDN image URL if Storage is unavailable. Recovery reads the owned option using the caller JWT, checks the current timestamp and thumbnail consent, then uses the service role only for Storage and `workspace_set_option_image`. A rejected RPC conflict removes its new upload. An ambiguous acknowledgement retains the object because the option could still reference it.

Run the isolated handler tests from the repository root with Deno. They use mocked Auth, scraper services, image downloads, Storage and RPC responses.

```powershell
npx.cmd --yes deno test --node-modules-dir=none edge-poc/supabase/functions/workspace-marketplace/handler_test.ts edge-poc/supabase/functions/marketplace-image/handler_test.ts
```

The legacy `marketplace-image` function serves browser image requests for HTTPS Tokopedia CDN URLs. It accepts only public raster content from `tokopedia-static.net` and its subdomains, refuses redirects and images over 8 MiB, and sends no caller credentials upstream. It requires no secrets. Its gateway JWT verification is disabled because browser image tags cannot attach a bearer token. The authenticated marketplace and extraction functions keep JWT verification enabled.

## Production cutover checklist

**Final local validation is complete.** Both Angular profiles built, 34 focused Angular tests and 8 Edge Function tests passed, and the Supabase production bundle contained no ASP.NET API URL. The production service worker precaches the shell with zero API data cache groups. The earlier two-account test with a one-row PostgREST cap verified paginated workspace reads and bulk-save results. The Supabase build emitted a 291-byte initial bundle warning.

Production cutover is pending approval. P0 and P1 are already applied.

### Access, secrets, and dashboard settings

| Item | Reuse and action |
| --- | --- |
| GitHub and Vercel access | Use the existing Git authentication, connected Vercel Git integration, and Vercel dashboard session. Record the production deployment and confirm the configured Production Branch. |
| Supabase management access | Use the signed-in Scoop Supabase CLI for project `odxyokdewpjptmdtzahu` and the existing dashboard session for settings and secrets. Verify the CLI account can see the project before deploying. |
| Supabase runtime values | Reuse the Edge-provided `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`. The existing project URL and publishable key are already in Angular. Vercel has no new secret requirement. |
| `MARKETPLACE_EDGE_API_KEY` | Confirm the project secret already used by `marketplace-http` is available to the new function. Reuse its value without changing the existing extractor. |
| `SCRAPER_API_KEY` | If the matching invocation key is missing in Supabase Edge Function Secrets, copy the existing Render Scrapling value from authorized secret storage or the Render Environment dashboard. A Render management API key is unnecessary. Stop if the matching value cannot be retrieved. |
| Allowed origins and optional URLs | Set `WORKSPACE_MARKETPLACE_ORIGINS` to the exact stable preview and production origins, comma-separated. The existing Render `/scrape` URL is the default for `MARKETPLACE_SCRAPER_URL`. Set `WORKSPACE_PUBLIC_SUPABASE_URL` only if it differs from the runtime URL. |
| Storage and Auth | In Supabase, confirm the existing `marketplace-images` bucket allows public reads and service uploads while denying browser import writes. Preserve the current Auth Site URL and redirect allowlist. Add exact preview redirect URLs only if required for testing. |
| Smoke-test accounts | Use two dedicated production test accounts with fresh sessions obtained through normal sign-in. Earlier JWTs are unnecessary. Use uniquely named temporary decisions. |

The public image proxy needs no secrets. This release requires no database password or SQL migration. Keep server keys and user tokens out of Git, Vercel, chat, and logs.

### Git scope and deployment order

1. **Record the rollback baseline.** Capture the active Vercel deployment and build command, hosted ASP.NET API release, and current Data API, Auth and Storage settings. Confirm that the Render API and Scrapling auto-deploy filters exclude the proposed files before pushing to the production branch. Keep the hosted ASP.NET service available until production validation passes and through the rollback window.
2. **Prepare the reviewed commits on `release/supabase-cutover`.** Stage explicit paths and inspect the staged diff for each commit.
   - **Edge and rollout record** — `edge-poc/README.md`, `edge-poc/supabase/config.toml`, `edge-poc/supabase/functions/_shared/marketplace-image.ts`, the three files in each new function directory `marketplace-image/` and `workspace-marketplace/`, and `database/p1/README.md`.
   - **Angular adapter and PWA** — The reviewed changes to `client/README.md`, `client/angular.json`, the modified and new files under `client/src/app/`, and the environment files under `client/src/environments/`. The exact paths are listed under [Angular release allowlist](#angular-release-allowlist).
   - **Vercel selector** — After approval, add only `"buildCommand": "npm run build -- --configuration production,supabase-production"` to `client/vercel.json` in a separate commit. This setting applies to the release branch and leaves the normal Angular development and ASP.NET build commands available.

   Keep `DEV_HANDOFF.md`, both `anagram` files, local `database/p0/` files, P1 migrations, the existing `marketplace-http` function, `server/`, `scraper/`, and temporary files out of these commits.
3. **Push the release branch to Preview only.** With the reviewed release branch checked out, run `git push -u origin HEAD:refs/heads/release/supabase-cutover`. In Vercel confirm Framework **Angular**, Root Directory **`client`**, Install Command **`npm ci`**, Build Command **`npm run build -- --configuration production,supabase-production`** from the branch selector, and Output Directory **`dist/decision-workspace-web/browser`**. Preserve the checked-in SPA rewrites and service worker cache headers. Record the stable preview URL for the Supabase origin allowlist. The production branch stays at its baseline.
4. **Configure the dashboard prerequisites and deploy only the new Edge Functions.** From `edge-poc/`, use the existing authenticated CLI.

```powershell
supabase functions deploy marketplace-image --project-ref odxyokdewpjptmdtzahu --no-verify-jwt
supabase functions deploy workspace-marketplace --project-ref odxyokdewpjptmdtzahu
```

   Check that the public proxy accepts only the expected Tokopedia image requests and that the workspace function rejects unauthenticated requests. Keep the existing `marketplace-http` and Render releases in place.
5. **Enable the Data API at the approved gate.** In the production project's **Data API** dashboard settings, enable the API for the required `public` schema after reviewing the actual exposed objects and grants. Keep `auth`, `storage`, and `workspace_private` outside the exposed schema list. Resolve any unexpected existing exposure before activation. Do not reapply P0 or P1.
6. **Run the production-backed Preview smoke tests below.** Stop before promotion if any required check fails. After the preview passes and promotion is authorized, advance the configured Vercel Production Branch to the reviewed revision. Confirm the deployed tree and build command match the verified preview. Run the production-origin sign-in, workspace, marketplace, and installed PWA smoke checks.

### Production smoke tests

- **Auth and access** — Use two dedicated accounts. Verify sign-in, logout, switching accounts, protected deep links and recovery redirects. Confirm cross-account reads and writes are denied, old responses cannot repopulate state, direct browser table writes and EF migration history access are denied, and clients cannot execute the server-only image finalizer.
- **Workspace** — Use uniquely named temporary decisions for CRUD, options, criteria, scores, comparison, pagination, and bulk saves. Verify invalid writes preserve state, a stale option version returns `409`, and a missing version returns `428`.
- **Marketplace and images** — Verify live TikTok Shop and Tokopedia imports, including a supported short link, public Storage image access, the legacy Tokopedia proxy, Shopee manual entry, automatic recovery, thumbnail consent, and a conflict that preserves the previous image. Record cold and warm outcomes. Delete the temporary decisions and any positively identified smoke-test Storage objects created solely for the run.
- **PWA** — Verify a same-origin update on an installed client, session retention after reload, offline shell and feedback, and reconnect without mutation replay. Verify the fallback frontend can still use the hosted ASP.NET API.

### Rollback

1. If there is unexpected exposure, disable or restrict the Data API immediately. If Preview fails before promotion, keep the production frontend at its baseline and restore the pre-cutover Data API settings.
2. After promotion, restore the recorded Vercel production deployment on the same origin. If rebuilding, use `npm run build -- --configuration production` for ASP.NET Core and revert the separate Vercel build selector before the next Git-triggered release. Verify the service worker delivers the restored app.
3. For a functional rollback without an exposure incident, keep the Supabase routes available while installed clients upgrade to the restored frontend. Then restore the pre-cutover Data API settings. Preserve Auth, existing Storage objects, original extractors, hosted ASP.NET, and P0/P1.
4. Verify authenticated workspace reads and writes through ASP.NET, marketplace preview and images, and an installed PWA reload. Check interrupted writes before retrying.

### Angular release allowlist

```text
client/README.md
client/angular.json
client/src/app/account-isolation.spec.ts
client/src/app/app.config.ts
client/src/app/app.html
client/src/app/app.spec.ts
client/src/app/app.ts
client/src/app/core/auth/auth.interceptor.spec.ts
client/src/app/core/auth/auth.interceptor.ts
client/src/app/core/workspace-connection.spec.ts
client/src/app/core/workspace-connection.ts
client/src/app/features/decisions/components/marketplace-import/marketplace-import.html
client/src/app/features/decisions/components/marketplace-import/marketplace-import.spec.ts
client/src/app/features/decisions/components/marketplace-import/marketplace-import.ts
client/src/app/features/decisions/pages/decision-detail-page/decision-detail-page.html
client/src/app/features/decisions/pages/decision-detail-page/decision-detail-page.ts
client/src/app/features/decisions/pages/edit-criteria-page/edit-criteria-page.html
client/src/app/features/decisions/pages/edit-decision-page/edit-decision-page.html
client/src/app/features/decisions/pages/edit-decision-page/edit-decision-page.ts
client/src/app/features/decisions/services/decision-api.ts
client/src/app/features/decisions/services/option-image-recovery.ts
client/src/app/features/decisions/services/supabase-decision-api.local.spec.ts
client/src/app/features/decisions/services/supabase-decision-api.spec.ts
client/src/app/features/decisions/services/supabase-decision-api.ts
client/src/environments/environment-config.ts
client/src/environments/environment.dev.ts
client/src/environments/environment.supabase-local.ts
client/src/environments/environment.supabase-production.ts
client/src/environments/environment.ts
client/src/environments/hosted-supabase.ts
```
