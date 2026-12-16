# Supabase cutover and marketplace extraction progress

## Cutover — 2026-12-15

- The remote release branch is at `9f657c4` and `main` is at `0ff6cc5`. Vercel reported the Preview ready with `production,supabase-production`. The public request to the stable Preview received HTTP 302, so it did not reach the Angular shell. Hosted ASP.NET Core `/health` returned HTTP 200 in 0.14s.
- Supabase CLI reports `marketplace-image` v1 and `workspace-marketplace` v1 active. The latter and `marketplace-http` v4 have gateway JWT verification enabled. The earlier deployment checks covered CORS and unauthenticated rejection. The three required secrets were previously confirmed configured.
- A read-only config comparison confirms the Data API is disabled and the Preview password-reset redirect is absent. The next manual action is to add the exact Preview `/reset-password` URL under Supabase Authentication → URL Configuration → Redirect URLs. The Data API activation gate and authenticated two-account Preview smoke tests remain pending. Production promotion still requires approval.
- The marketplace experiments use the local `work/marketplace-reliability` worktree. The cutover branch is unmodified. No secrets, product HTML, or temporary diagnostic scripts are tracked.

## Marketplace baseline

| Marketplace | Saved local HTML | Hosted evidence |
| --- | --- | --- |
| TikTok Shop | 5/5 fields | Supabase Edge HTTP 200, 5/5, 6.35s first invocation and 1.69s reused worker |
| Tokopedia | 5/5 fields | Existing 13.70s HTTP 504 was from the ASP.NET predecessor. It does not classify current Render Scrapling behavior. |
| Shopee | 3/3 text and image fields, prices null | Supabase Edge HTTP 502 twice, 0/3, 0.62s and 0.30s total. The old Render request `76a4d0f1-42bb-4c02` has no upstream trace available here. |

## Local live experiments

- TikTok saved direct URL: HTTP success page titled `Security Check` with no router payload. Existing Scrapling extraction rejected the page in 0.16s. The original benchmark short link separately resolved to a product page and extracted all five fields in 1.58s. A later canonical URL check confirmed that both links refer to product 1738130900974340055. The deployed Edge extractor remains unchanged.
- Shopee direct URL: the pinned HTTP path extracted name, image and description in 0.78s. A separate request returned no embedded state, and a later request returned valid state. Both the saved page and a live product response contained only `WebSite` and `BreadcrumbList` JSON-LD. The saved embedded price fields were null and the page exposed no price metadata. This rules out a JSON-LD product fallback for that fixture.
- Tokopedia short link resolved to a different listing than the saved Tokopedia direct URL. The stock Chromium path saw HTTP 200 but no `h1` before its 45s selector wait and hit the 60s overall deadline. A plain HTTP request for the saved direct listing had its HTTP/2 stream reset by the upstream.
- Render scraper health returned HTTP 200 in 0.13s after an earlier attempt timed out at 25s. This only verifies that the service became responsive. No authenticated scraper key, Render request logs, or runtime memory telemetry were available.

## Isolated changes and verification

- Tokopedia waits for a heading and a listing-specific price or description element, and drops the global network-idle requirement. A header alone is no longer treated as a product. A Windows diagnostic run without the idle wait saw the Tokopedia short-link listing, price, and description in 12.50s. The candidate extracted all five fields from the direct listing in 7.53s, but the short link timed out in a separate Windows run. These observations demonstrate variability.
- The Python scraper distinguishes missing or malformed Shopee state from upstream status and redirect failures. Logs include bounded reason codes and durations, with no product URLs, raw HTML, or credentials. Shopee prices remain null. TikTok extraction logic, authentication, redirect admission, DNS pinning, and timeout caps are unchanged.
- All 16 scraper unit tests passed. The candidate Docker image built. A loopback Docker smoke test returned public health HTTP 200, HTTP 401 for both missing and invalid keys, and HTTP 200 for Shopee with three fields and both prices null in 1.11s.

| Linux Docker configuration | Tokopedia direct | Tokopedia short | Shopee direct | Peak memory |
| --- | --- | --- | --- | --- |
| Baseline at 0.15 CPU, 512 MiB | Timeout, 73.60s | Timeout, 84.21s | 3 fields, 1.54s | About 512.5 MiB |
| Candidate at 0.15 CPU, 512 MiB | Timeout, 61.21s | Timeout, 61.00s | 3 fields, 0.81s | About 512.0 MiB |
| Candidate at 1 CPU, 512 MiB | HTTP 200 page without usable product details, 59.23s | — | — | About 452.6 MiB |

The low-CPU cgroups recorded throttling and memory-limit events, with zero OOM kills. The 1-CPU run still failed to extract a product without hitting the memory cap. A separate short-link trace at 1 CPU captured an HTTP 200 document after 16.74s with no title, heading, price, or description at capture time. The document and some first-party asset and data requests succeeded. Blocked third-party requests and a blocked `assets.tokopedia.net` script appeared in the successful Windows trace too, so the comparison does not establish them as the cause. Resource pressure is reproducible, but it does not explain every failure and does not establish the cause on Render. The local Linux containers share this workstation's internet connection.

## Alternatives screened

- Public JSON-LD is low-cost and useful where a genuine `Product` and price offer exist. Neither Shopee response inspected supplied them. No guessed prices or breadcrumb-derived product records are used.
- The saved Tokopedia HTML had no Product JSON-LD or recognized Next.js, Apollo, or initial-state payload. The regular HTTP attempt also did not supply usable HTML. Rendered DOM remains the only verified source here. No undocumented marketplace APIs were called.
- A library substitution would not supply data absent from the response. Keep Scrapling and the current outbound controls.
- Render Free documents spin-down after 15 idle minutes. Cloudflare Browser Run Free documents a 10-minute daily browser budget. A hosted browser can shift Chromium resource usage, but still requires platform credentials and evidence that the marketplace permits that access. Supabase Edge's 150s request idle and Free worker lifetime make it suitable for bounded HTTP calls, with the existing Render route for Chromium.
- Official partner APIs are a path to investigate with authorized catalog access. No documented unauthenticated arbitrary-product endpoint was verified for Shopee or Tokopedia. The TikTok Shop partner docs are accessible, but this experiment has no authorized catalog integration.

## Remaining gates

- The exact Preview Auth redirect was subsequently saved and verified by a read-only CLI check. The Data API is still disabled. The dashboard hides Settings in this state. A CLI diff using a deliberately different schema value reported the remote schema list as null, a dry-run config pull omitted it, and a read-only SQL query found neither a session schema setting nor a PostgREST authenticator role override. None of these establishes that only `public` is configured. Leave the API disabled pending an authoritative schema check or separately authorized activation that explicitly sets the schema allowlist in the same change. Authenticated two-account Preview smoke tests and promotion approval are still pending.
- Tokopedia has no repeatable success under the 0.15 CPU / 512 MiB profile. Verify the live Render deploy revision, request timeline, browser outcome, CPU and memory with authorized diagnostics before choosing a hosting change.
- Shopee works on some local responses, but the hosted failure still has no upstream status or page markers. The isolated diagnostic change can distinguish these failures after a separately reviewed rollout. There is no verified source for current or original Shopee prices.

References: [cutover checklist](../edge-poc/README.md#production-cutover-checklist), [ASP.NET timeout investigation](marketplace-preview-504-investigation.md), [Render Free](https://render.com/docs/free), [Supabase Edge limits](https://supabase.com/docs/guides/functions/limits), [Cloudflare Browser Run limits](https://developers.cloudflare.com/browser-run/limits/), [Google Product structured data](https://developers.google.com/search/docs/appearance/structured-data/product-snippet).

## Follow-up experiments — 2026-12-16

- **Tokopedia transport**. The public direct URL timed out in 12.01s with ordinary HTTP/1.1. With HTTP/2 disabled in the existing restricted Chromium route, the direct listing still lacked usable details after 55.69s and the short link timed out after 60.16s. No transport change shipped.
- **Tokopedia headless shell**. Scrapling with Chromium's separate headless-shell binary peaked at about 309 MiB at 0.15 CPU / 512 MiB, with no memory-limit events. The direct listing still failed with a browser error in 13.20s. A Windows headless-shell diagnostic identified a navigation HTTP/2 protocol error on the marketplace home page. Lower memory alone did not restore extraction.
- **Tokopedia page readiness**. An isolated Patchright probe, using the same restricted CONNECT proxy and Scrapling for parsing, tried DOMContentLoaded with a separate listing-selector deadline. At 0.15 CPU / 512 MiB it failed during navigation in 16.91s and peaked at about 405 MiB. Kept the existing Scrapling browser route.
- **Metadata alternatives**. The rendered Tokopedia fixture contains product Open Graph tags and a current-price tag, but the public HTTP probes did not retrieve usable HTML. The Shopee fixture contains a listing-specific social preview, including a promotional description, but still has no price metadata or Product JSON-LD. A fresh Windows probe failed before fetch at DNS resolution. There is no observed state-less Shopee response with verified product fields to justify accepting social previews as product details.
- **Diagnostics**. The known TikTok `Security Check` is classified without attempting further access. HTTP DNS timeouts now have a distinct log reason. HTTP response statuses and the authentication contract are preserved.
- **Validation**. All 18 scraper unit tests passed and the final Docker image built. At 0.15 CPU / 512 MiB, the authenticated local service returned HTTP 200 for the TikTok short link with five fields in 1.55s, and HTTP 200 for Shopee with three fields and two null prices in 1.26s. The new probes were local, with the original outbound destination policy and time caps in effect for the committed scraper.

## Automatic imports after 46d79bc

All work here is local to the isolated branch. Existing production results above refer to older code. The production Data API remains disabled.

- Tokopedia returned both a 22,355-character JavaScript shell with `#zeus-root` and complete HTML with a product heading and price metadata. A pinned HTTP request for the Trondheim short link took 1.83s in the latter case. The scraper now checks the document before launching Chromium. The rendered Cartiera fixture directly yielded the two prices and a 1,173-character description.
- Rendering a captured shell in memory reached DOM readiness in 19.99s and page load in 22.39s, but yielded zero product fields at 52.60s. Replaying HTML was discarded. A regular Chromium trace reached page load at 33.79s and showed Tokopedia's temporary outage message, `Ada gangguan di rumah Toped`, with a reload button. The response had HTTP 200. Waiting for a heading alone wasted the remaining deadline. The updated readiness selector recognizes this exact state and allows one bounded, validated HTTP reload. It never retries a login, challenge, 403 or 429.
- Shopee's original Deno HTTP transport returned 206,534 characters in 481ms locally, without a redirect to a different path or embedded state. A diagnostic follow-up saw 11 scripts, zero heading, no product ID and no social metadata. The Scrapling transport for the same URL returned around 832,000 characters with item data. This reproduces a transport-dependent difference locally. No authenticated Render logs or new hosted page samples are available to identify the hosted cause.
- The inspected Shopee item had six null price fields, no visible price and no price metadata. The scraper now recognizes explicit IDR regular and sale metadata, verified with fixtures. It avoids assuming units for raw integers. The local workspace function tries Render for Shopee and keeps manual entry on failure. Image storage and guarded refresh now accept the observed Shopee file host and the exact TikTok image host `p16-oec-sg.ibyteimg.com`. The original TikTok extractor is unchanged.

### Local Docker trials

Each case started a fresh container capped at 0.15 CPU, 512 MiB RAM and no additional swap. Timings cover the authenticated loopback request after Uvicorn startup, including any Chromium launch. CPU seconds are the cgroup usage delta. Peak memory covers the whole container lifetime. Zero OOM kills were recorded. These are individual observations on the local network.

| Listing and input | HTTP | Fields out of five | Wall seconds | CPU seconds | Peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Trondheim short, before outage handling | 504 | 0 | 61.85 | 5.592 | 423.8 |
| Cartiera direct, before outage handling | 504 | 0 | 61.34 | 5.108 | 409.8 |
| Elaris slug | 200 | 3 | 1.90 | 0.047 | 54.9 |
| Elaris numeric URL | 200 | 3 | 0.93 | 0.042 | 55.1 |
| Hamata short | 200 | 5 | 1.58 | 0.042 | 52.2 |
| Hamata canonical direct | 502 | 0 | 0.51 | 0.031 | 50.9 |
| Trondheim short, outage recognized and reload successful | 200 | 5 | 45.38 | 3.907 | 388.2 |
| Cartiera direct, outage recognized and reload successful | 200 | 5 | 32.60 | 3.320 | 382.7 |
| Cartiera direct, HTTP alone | 200 | 5 | 7.23 | 0.045 | 51.9 |
| Trondheim short, HTTP alone | 200 | 5 | 8.04 | 0.053 | 51.2 |
| Elaris numeric URL, final parser | 200 | 3 | 1.07 | 0.041 | 55.5 |
| Elaris slug, final parser | 200 | 3 | 0.85 | 0.042 | 55.6 |

The two Shopee inputs identify one product. The two TikTok inputs also identify one product. A direct URL returning no usable router data remains a failure. No access page is bypassed.

Browser startup was 6.76s for Trondheim and 6.93s for Cartiera in the two successful recovery runs. Source-level tests cover an outage repeated after one reload, denied requests, stream reset handling, and redirect validation. The optional Shopee structured-data path accepts a matching seller and item with a single explicit IDR offer. A discounted price and a higher strikethrough price were verified with fixtures following [Google's public offer examples](https://developers.google.com/search/docs/appearance/structured-data/merchant-listing). The live sample did not expose a Product offer. No seller integration, marketplace account, paid API or extra runtime library was used.

### Workspace integration and remaining limits

The local Deno workspace handler used the real TikTok HTTP handler, a loopback Docker scraper with an ephemeral key, and live image requests. Auth and Storage used in-memory test doubles. No production project received uploads or test writes.

- Elaris numeric URL returned a preview in 1.36s. The Shopee image host returned HTTP 200 JPEG. The preview contained a name, description and image. The form could supply its own price.
- Hamata short link returned a preview in 1.46s with Rp397,000 and a WebP image from the observed host. The image response was HTTP 200.
- Trondheim returned HTTP 502 in 38.56s during an integration attempt. Cartiera returned HTTP 502 after 30.61s with a browser `TargetClosedError`. The scraper now handles that specific exception with one HTTP reload, using the same retry budget as a temporary outage. Its unit test simulates a closed target. This depends on the pinned Patchright implementation's exception type.
- A later Cartiera request returned HTTP 502 in 41.44s. Chromium showed the outage message and the HTTP reload also failed to supply a product. The container recorded zero OOM kills, peak memory of 453.3 MiB and throttling in 259 of 361 periods. An experimental early transport retry took 17.42s for two unsuccessful Cartiera reads. It was discarded. In the same experiment Trondheim returned all five fields by HTTP in 1.12s.
- A separate Trondheim integration run returned HTTP 502 in 56.17s. The cgroup reached 512 MiB and recorded one OOM kill. The browser closed, then the HTTP reload yielded no product. This confirms a local resource failure. It cannot establish the cause of a particular Render request.
- Two lower-memory options were tested and excluded. The separate Chromium headless shell returned browser errors for both listings. Trondheim used 0.881 CPU seconds, peaked at 302.4 MiB and failed in 14.05s. Cartiera used 0.799 CPU seconds, peaked at 198.8 MiB and failed in 13.16s. Limiting V8 old space to 128 MiB and disabling GPU rasterization still produced one OOM kill at 512 MiB for Cartiera after 42.06s and 4.369 CPU seconds. Trondheim used HTTP alone on that run and succeeded in 1.41s with 0.041 CPU seconds and 53.7 MiB, so it did not test the browser flags.

### Verification

The final scraper Docker image built. All 28 Python tests, 18 Deno tests and 13 focused Angular tests passed. Deno format and lint checks passed. The Angular Supabase production build passed with a 469-byte initial bundle budget warning. The three saved HTML fixtures produced 5/5 fields for TikTok and Tokopedia and 3/5 for Shopee. The live benchmark can be repeated using the [scraper instructions](../scraper/README.md#live-local-benchmarks).

The working local paths improve availability without establishing hosted reliability. Keep the release separate. After approval, validate the candidate with authenticated requests from an isolated hosted environment, including direct and short links, cold and warm runs and a second independent Shopee listing with a visible public price. Capture status, stage, request duration, CPU, peak memory and OOM events without logging credentials or page bodies. Verify real Storage writes and guarded recovery with disposable fixtures, manual fallback after an unavailable listing, and unchanged TikTok behavior before any production cutover.
