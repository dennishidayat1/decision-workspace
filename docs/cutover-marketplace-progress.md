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

## Tokopedia memory investigation from f3ede3c (2026-12-16)

Local Docker Desktop, 0.1 CPU, 512 MiB RAM, no additional swap. Requests used authenticated loopback HTTP in one worker. The benchmark samples cgroup v2 memory every 100 ms and at stage transitions. Peaks include the server, test harness, subprocesses and charged file cache. The kernel peak is cumulative across requests. Settled values and process lists are taken two seconds after each response.

### Where the baseline reached the limit

| Listing | HTTP MiB | Startup | New page | Navigation | Render | Shutdown | Settled | Wall s | CPU s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cartiera direct | 52.9 | 263.8 | 276.1 | 505.3 | 512 | 408.9 | 61.2 | 62.80 | 5.374 |
| Trondheim short | 63.0 | 282.0 | 284.3 | 496.3 | 512 | 410.5 | 64.2 | 64.10 | 5.260 |

Both returned 504. Neither recorded an OOM kill in this run. Earlier testing at 0.15 CPU recorded a kill. The main increase occurred during navigation and rendering, so faster startup alone cannot keep peak usage below 400 MiB. The earlier headless-shell and V8 experiments already failed to meet the extraction requirement.

### HTTP alternatives

- With an 18-second transport window, the two listings initially returned generic shells after 9.93 and 8.46 seconds. Later HTTP requests returned all five fields in 5.92 and 1.01 seconds. Retrying a transient shell can work without JavaScript.
- At the original eight-second timeout with 3 and 6 second delays, 4/6 requests succeeded. Trondheim returned 504, 200, 504 in 34.19, 23.96 and 32.82 seconds. Cartiera returned 200 in 18.75, 5.60 and 25.39 seconds. Peak was 60.8 MiB for Tokopedia. Expanding the per-attempt window to 14 seconds delivered only 1/4 successes. The three failures took 42.88 to 49.03 seconds. Discarded the longer timeout.
- The public mobile Cartiera URL redirected with 301 to the desktop listing. The observed HTML was again a 22,650-byte shell. The request ended with 502 in 37.62 seconds at 52.2 MiB. The saved product page also advertises the desktop host for both canonical and alternate links.
- The candidate checks for a heading plus explicit product price metadata before rendering. On workers with at most 512 MiB remaining it skips Chromium and allows two fresh DNS-pinned listing requests after 3 and 12 seconds within the existing deadline. Known access restrictions stop processing. An optional `TOKOPEDIA_HTTP_ONLY=1` forces this behavior when the host hides the quota.

| Label in execution order | HTTP | Fields | Attempts | Wall s | CPU s | Kernel peak MiB | Settled MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Trondheim short | 200 | 5 | 2 | 16.52 | 0.100 | 52.8 | 52.5 |
| Cartiera | 200 | 5 | 1 | 1.42 | 0.038 | 55.0 | 54.2 |
| Trondheim short | 502 | 0 | 3 | 35.36 | 0.137 | 55.3 | 54.5 |
| Cartiera | 200 | 5 | 1 | 5.28 | 0.046 | 56.3 | 55.7 |
| Trondheim short | 200 | 5 | 1 | 1.10 | 0.037 | 57.0 | 56.2 |
| Cartiera | 502 | 0 | 3 | 32.74 | 0.125 | 57.7 | 56.9 |
| TikTok Hamata short | 200 | 5 | 1 | 1.44 | 0.038 | 58.9 | 57.8 |
| Shopee Elaris | 200 | 3 | 1 | 1.58 | 0.044 | 61.9 | 61.8 |

Both failures ended on an unrendered shell. Shopee still lacked public prices. Each request left zero helper processes and recorded zero OOM kills. No browser launched at 512 MiB. The live results establish memory headroom while extraction remains intermittent.

A second worker compared the same Trondheim path without tracking parameters and through its short link. The direct URL succeeded in 6.77 seconds (0.055 CPU seconds, 52.6 MiB peak). The short link then returned 502 in 36.91 seconds (0.144 CPU seconds, 54.5 MiB) and the direct URL returned 502 in 38.44 seconds (0.149 CPU seconds, 55.1 MiB). Both failures ended on shells. The short redirect adds only UTM tracking parameters. Removing them would not reliably restore a product. Across these two candidate sequences 5/9 Tokopedia requests delivered all five fields. This small variable sample does not establish an optimal retry delay.

### Cleanup and sustained load

Without a container init process two sequential synthetic browser requests left four then eight Chrome or crashpad helpers. The image now uses Tini as a subreaper. In an offline 768 MiB container at 0.1 CPU, two successful synthetic requests peaked at 305.3 and 308.4 MiB and left no helpers. The [reproducible cleanup check](../scraper/README.md#live-local-benchmarks) then forced a timeout followed by a successful fetch. It returned 504 then 200, peaked at 304.2 then 309.5 MiB, settled at 55.4 then 57.0 MiB and left zero helpers after each. This larger container tests lifecycle only.

Offline at 512 MiB and 0.1 CPU, 200 parses of the saved Tokopedia HTML peaked at 51.70 MiB. A second replay used a loopback HTTP fixture with real curl sessions and direct FastAPI handler calls. All 300 extractions returned five fields. Memory moved from 51.41 to 51.65 MiB with a 52.11 MiB peak and eight file descriptors at each sample. These replays exclude public DNS and TLS.

### Resume here

The Docker build and 32 Python tests passed. No production deployment or cutover changes. After separate approval, run this image on an isolated Render Free service with HTTP-only mode explicitly enabled. Compare repeated authenticated direct and short inputs across cold and warm workers, including independent products. Record field counts, timings, memory and OOM events alongside safe reason codes. Verify unavailable listings still allow manual entry. Do not treat the memory fix as evidence of dependable upstream availability. No product fields can be extracted from the observed generic shell alone.

## Isolated Render validation preparation (2026-12-16)

The user approved pushing the reliability branch and testing a separate Render Free service only if there are no additional charges. Pushed and verified `origin/work/marketplace-reliability` at `2d61dca1a25db4d45a42d72ca5b34a38033b995e`. Keep the remote there until the baseline has been measured. No changes to main, the existing service or the cutover.

Render CLI 2.44.0 was downloaded from the official GitHub release and its SHA-256 matched the published asset digest. The saved workspace and refresh token were empty. The CLI returned `failed to create client: run render login to authenticate`. Requested a local CLI login. No hosted service has been created or tested. No Render charges have been authorized. [Free service rules](https://render.com/docs/free) include shared workspace quotas, with potential overages for [outbound bandwidth](https://render.com/docs/outbound-bandwidth) and [build minutes](https://render.com/docs/build-pipeline). Verify remaining free hours, included Starter build minutes, bandwidth and overage exposure before creation. Avoid depleting shared allowances for production.

### Local comparison baseline only

Used the previously built `2d61dca` Docker image with 512 MiB, no extra swap, 0.1 CPU and explicit HTTP-only mode. A fresh container took 9.80 seconds from Docker invocation to healthy. The new external benchmark exercised the real HTTP endpoint with a disposable key. Public health returned 200, missing and random keys returned 401, and a valid key reached URL validation and returned 400 for a reserved unsupported URL. The following requests were warm. Aggregate container CPU from startup through the seven cases was 1.155 seconds with a 58.76 MiB peak and zero OOM kills.

| Case | HTTP | Fields | Seconds |
| --- | ---: | ---: | ---: |
| Hamata short | 200 | 5 | 1.781 |
| Elaris slug | 200 | 3 | 1.266 |
| Cartiera | 200 | 5 | 1.359 |
| Trondheim short | 200 | 5 | 1.094 |
| Elaris numeric | 200 | 3 | 0.953 |
| Hamata direct | 502 | 0 | 0.390 |
| Trondheim direct | 200 | 5 | 9.657 |

Additional local public listing samples used the same constrained image and the instrumented loopback benchmark. Memory is the cumulative peak within each worker. All had zero OOM kills and zero residual helper processes.

| Case | HTTP | Fields | Seconds | CPU s | MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Shopee 310289819 | 502 | 0 | 1.30 | 0.055 | 54.8 |
| TikTok guitar short | 502 | 0 | 1.03 | 0.034 | 55.9 |
| Shopee 10949433639 | 502 | 0 | 1.07 | 0.040 | 57.7 |
| Shopee Hana | 200 | 3 | 1.45 | 0.059 | 57.3 |
| TikTok ampoule short | 502 | 0 | 1.01 | 0.032 | 58.4 |
| Shopee serum | 200 | 3 | 1.19 | 0.046 | 59.0 |
| Shopee 310289819 diagnostic | 502 | 0 | 0.72 | 0.041 | 59.4 |
| TikTok Jenang short | 200 | 4 | 1.73 | 0.048 | 52.5 |
| TikTok gamepad short | 502 | 0 | 1.14 | 0.034 | 53.0 |
| Shopee Halvora short | 502 | 0 | 1.17 | 0.046 | 52.9 |

Jenang provided all fields except original price. Guitar and ampoule returned tiny “not found” documents at the short host. Gamepad also lacked product data. Hana and serum had matching seller and item IDs, name, image and description, without public prices or a matching Product offer. The two older numeric examples lacked usable product data. The diagnostic for 310289819 found an entry without name, title, images, description or prices. Halvora redirected by 301 to Shopee's `/opaanlp` landing page. Its HTTP 200 response had no recognized listing IDs in the path, public Product schema, embedded product module or ordinary listing link. No verification or access page was bypassed. No reliable extraction fix was demonstrated by these failures.

### Next action after login

1. Confirm workspace quotas and no additional charges. Use a new `decision-workspace-scraper-lab` Free web service in Singapore, Docker root `scraper`, branch `work/marketplace-reliability`, auto-deploy off, health path `/health`, `TOKOPEDIA_HTTP_ONLY=1` and an independent random `SCRAPER_API_KEY`. Verify the deployed SHA and assigned hostname in Render. Never reuse production secrets.
2. Run [benchmark_hosted.py](../scraper/tests/benchmark_hosted.py) with the scraper development dependencies, `PYTHONPATH=scraper` from the worktree root, and the test key in process-only `SCRAPER_LAB_API_KEY`. Pass the verified lab hostname followed by `hamata jenang elaris hana serum halvora cartiera trondheim elaris-id hamata-direct trondheim-direct cartiera trondheim`. The host guard excludes production. A mock transport verified failed-auth stopping, redirect refusal, successful sequencing and output redaction. No product payloads or key values are emitted.
3. Match UTC request timestamps to Render logs and CPU and memory metrics where available. Measure a cold wake only after confirmed spin-down with no intervening requests. Keep first health latency separate from warm extraction. For failures capture safe reason codes before changing extraction. Recheck remaining allowances before any further deploy.

### Render authentication and allowance check (2026-12-16)

The user completed the Render CLI login. Verified authentication and selected the sole workspace, My Workspace, in the local CLI. Both existing services use Free compute and Starter builds in Singapore. No lab service existed. The remote lab branch still pointed to `2d61dca`. The prepared create request explicitly selects Free, Docker, the lab branch, root `scraper`, health path `/health`, previews off and auto-deployment off. Its local checks passed without submitting a create request.

Read-only December service data showed one deployment per existing service, under three minutes of combined elapsed deployment time, and approximately 0.36 MB of combined reported bandwidth. These figures exclude any resources absent from the current inventory and do not establish billable usage. The Render public OpenAPI schema has service metrics but no workspace remaining-allowance endpoint. The CLI workspace details omit billing balances too. Check [Monthly Included Usage](https://dashboard.render.com/billing#included-usage) for Free hours, bandwidth and pipeline minutes before creating the lab. Do not infer a zero-cost guarantee from the Free compute plan.

The historical Free scraper reported limits of 0.15 CPU and approximately 512 MiB on December 5. CPU and memory metrics were accessible at 30-second resolution. Report sampled usage separately from per-request timings and kernel peaks. A read-only log search returned no matches for the earlier Shopee request ID or the marketplace name. The prior hosted failure remains unattributed. No production requests or settings changes were needed for these checks.

## Isolated hosted validation (2026-12-16 UTC)

The user confirmed workspace usage of 3.53/750 Free hours, 0 MB/5 GB, 2/25 services and 1/500 pipeline minutes. Created only `decision-workspace-scraper-lab` on Render Free in Singapore with Starter builds, HTTP-only mode, an independent random API key, previews and auto-deploy off. All deploys came from `work/marketplace-reliability` with root `scraper`. Render reported 0.15 CPU and 512 MiB. Neither existing service was targeted. The following results supersede the preparation blockers above.

### Warm hosted runs

Each cell gives seconds from the external client. HTTP 200 and five fields unless marked. Four fields omit original price. All HTTP 502 results had zero fields. A dash means the case was skipped. Deployment health checks run before a new build becomes live, so these first client health requests were already warm.

| Input | 2d61dca | 346c081 | 00ccb32 |
| --- | ---: | ---: | ---: |
| Health | 0.187 | 0.225 | 0.139 |
| TikTok Hamata short | 0.947 | 1.182 | 1.005 |
| TikTok Jenang short | 0.974 (4) | 1.444 (4) | 0.996 (4) |
| TikTok Hamata direct | 0.076 (502) | — | — |
| Tokopedia Cartiera | 3.267, 13.416 | 4.669 | 31.158 |
| Tokopedia Trondheim short | 12.382, 2.706 | 16.712 | 36.094 (502) |
| Tokopedia Trondheim direct | 13.216 | 12.916 | 4.954 |
| Tokopedia Erigo | — | 14.372 | 3.711 |
| Tokopedia 3Second | — | 1.333 (4) | 0.900 (4) |
| Shopee Elaris | 0.189 (502) | 0.316 (502) | 0.095 (502) |
| Shopee Elaris numeric | 0.185 (502) | 0.263 (502) | 0.079 (502) |
| Shopee Hana | 0.184 (502) | 0.242 (502) | 0.102 (502) |
| Shopee serum | 0.185 (502) | 0.139 (502) | 0.097 (502) |
| Shopee Halvora short | 0.219 (502) | 0.329 (502) | 0.355 (502) |
| Shopee pouch short | — | — | 0.229 (502) |

Public health returned 200. Missing and random keys returned 401. A valid lab key reached URL validation and returned 400 for a reserved invalid domain, then allowed real imports. TikTok's direct link returned a security check. No further requests were made to that direct URL. Both TikTok short links continued to work.

### Diagnosis and fixes

- `346c081` added structural diagnostics without payloads, URLs or credentials. Shopee can recover a matching title and picture from a public card only when its seller/item pair, image host and title format match. A saved listing reduced to public meta tags yielded exactly the same name and image. The promotional description was excluded. Partial embedded records can also use the verified title and first gallery image fields. All 35 tests passed.
- Direct Shopee inputs returned upstream HTTP 200 with **157,003 bytes, 12 scripts, no embedded product module, no Open Graph URL and no JSON-LD** in Singapore. The later diagnostics also found no requested item ID in these bodies. Locally, Elaris, Hana and serum returned 835,577, 851,290 and 779,612 bytes with 23–24 scripts and embedded state. Their local imports yielded three fields in 1.25, 1.18 and 0.77 seconds. The cause of the response difference is unknown. The available evidence does not establish an IP block or a region policy.
- `00ccb32` fixed the Shopee short-link path. Two links led to `/opaanlp/{seller}/{item}` pages containing a JavaScript prompt. The two IDs matched the public records for a cotton shirt and a pouch. A validated canonical product request recovered name, image and description for each locally. In Singapore both 206,535-byte share pages led to the correct product paths but received the same generic 157,003-byte response. The resolver ignores query destinations, consumes the existing redirect budget, rechecks DNS, and rejects identity changes or known sign-in and verification pages. All 37 tests passed.
- The new Erigo and 3Second listings matched the local field counts, five in 13.23 seconds and four in 6.44 seconds locally. For Trondheim, the hosted retry recovered a 22,654-byte shell with a 286,604-byte listing. Cartiera recovered after a shell and timeout. One Trondheim short-link run received two transport timeouts and then a 22,619-byte shell, exhausting all three attempts. `c69e2c2` permits one extra reload only if the first HTML after two transport failures is a shell. Repeated HTML shells, outages and access denials do not get that extra attempt. The original 60-second deadline remains. All 38 tests passed, including simulated recovery, denial and exhaustion.

### Final hosted revision and suspension (2026-12-19 UTC)

Render confirmed `c69e2c244e542abb87918369fb9d4cbc28b4e38c` live. On December 16 the external process stopped reporting to the session after three product results. Render access logs supplied the remaining HTTP statuses in request order. No client timings or field counts are inferred for those six cases. No hosted trace showed the special fourth attempt, so its effect on reliability remains unmeasured.

| Input | Dec 16 HTTP / client seconds | Dec 19 HTTP / client seconds | Dec 19 fields |
| --- | --- | --- | ---: |
| Tokopedia Trondheim short | 200 / 4.809 | 200 / 0.940 | 5 |
| Tokopedia Cartiera | 200 / 1.035 | 200 / 10.319 | 5 |
| Tokopedia Erigo | 200 / 6.219 | 200 / 3.048 | 5 |
| Tokopedia 3Second | 200 / logs only | 200 / 4.181 | 4 |
| Tokopedia Trondheim direct | 200 / logs only | 200 / 2.294 | 5 |
| TikTok Hamata short | 200 / logs only | 200 / 1.034 | 5 |
| TikTok Jenang short | 200 / logs only | 200 / 1.022 | 4 |
| Shopee Elaris | 502 / logs only | 502 / 0.219 | 0 |
| Shopee pouch short | 502 / logs only | 502 / 0.297 | 0 |
| Shopee Hana | — | 502 / 0.306 | 0 |
| Shopee Halvora short | — | 502 / 0.339 | 0 |
| Shopee serum | — | 502 / 0.178 | 0 |
| Shopee Elaris numeric | — | 502 / 0.206 | 0 |

- Across four builds, the access log showed 34 product successes and 26 failures. Tokopedia succeeded on 24/25, TikTok short links on 10/10, TikTok direct on 0/1 and Shopee on 0/24. These are repeated requests for a small sample of products. Six rounds of auth checks produced 12 expected 401s and six expected 400s. The final Shopee responses were 157,001 bytes with no requested item marker, embedded state, Open Graph URL or JSON-LD. No appropriate public details were available to reconstruct a listing.
- The worker shut down on December 16 at 16:43:05. On December 19 the first health probe at 06:03:11 returned a non-JSON 502 in 0.927 s. The next public probe took 27.898 s and reached 200 about 40 seconds after the initial probe, including the interval between calls. Startup completed at 06:03:49.937. Warm health was 0.578 s. The local benchmark now records time to readiness and retries one public health request after a gateway error. Four mock cases passed covering warm, cold, persistent failure and denial. It never repeats an authenticated request automatically.
- Render's 30-second samples reached 67.0 MiB and 0.0553 CPU with limits of 512 MiB and 0.15 CPU. These are sampled maxima, not instantaneous peaks. No OOM or failed deployment events appeared. Four Starter build intervals totaled about 139 seconds. The hourly bandwidth query returned approximately 0.36 MB at the time of review. Usage reporting can lag, and billing balances are dashboard-only.
- Render recorded `service_suspended` at 06:04:40 UTC on December 19. Confirmed only the lab was suspended. Both pre-existing services remained on main and unsuspended. Auto-deploy was off. No production promotion or cutover changes. Keep the lab suspended. Further Shopee work needs an authorized source that actually supplies product details from the hosted environment. Preserve manual entry for missing fields and unavailable listings.

## 2026-12-21 — Isolated Preview integration

- Prepared preview/dw-cutover from release 9f657c4 and its descendant ecd1d0c. Compared with hosted c69e2c2, only the progress log and health probe changed. The scraper runtime is identical. The suspended lab stays suspended.
- Keep TikTok short links on marketplace-http, and Tokopedia on the authenticated Render route. Allow the observed TikTok CDN host exactly. Shopee stays manual in both the adapter and function. The lab benchmarks above do not establish end-to-end results for the existing hosted functions or production scraper.
- Preview requests retain no-store, offline rejection and account cancellation. They do not count as saves. Users can cancel or continue manually, with a two-minute browser timeout. Cancellation cannot guarantee that an upstream service stops processing.
- Local verification passed 70 Angular tests, then 13 focused tests including overlapping import cases, a new timeout case and the portfolio adapter. Nine Deno handler tests passed. The Supabase production build exceeded the warning budget by 1.61 kB. It includes the offline shell, zero service worker data groups and no Render endpoint or ASP.NET decision route.
- Two isolated accounts exercised local Auth, CRUD, comparison, concurrency and access denial. Local Storage and guarded image recovery passed with fixture marketplace and CDN responses, including stale and cross-account rejection. The disposable local stack was removed.
- Read-only hosted checks found the Data API disabled and db_schema empty. The public, extensions search path does not expose either schema. Hosted workspace verification requires separate approval and public-only exposure. Register the new Preview origin and password-reset redirect before hosted smoke tests. Leave existing origins and the ASP.NET portfolio profile intact. The new CDN rule and scraper revision need separate deployment approval for hosted parity.
