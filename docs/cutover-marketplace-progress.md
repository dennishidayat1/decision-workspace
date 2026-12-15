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

- TikTok saved direct URL: HTTP success page titled `Security Check` with no router payload. Existing Scrapling extraction rejected the page in 0.16s. The original benchmark short link separately resolved to a product page and extracted all five fields in 1.58s. These URLs represent different listings. The deployed Edge extractor remains unchanged.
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
