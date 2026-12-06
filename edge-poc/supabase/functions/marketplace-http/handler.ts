import { createHash, timingSafeEqual } from "node:crypto";
import {
  expectedFields,
  extractProduct,
  type Marketplace,
  type Product,
} from "./extract.ts";
import {
  fetchProductHtml,
  productUrl,
  ScrapeError,
  upstreamError,
} from "./outbound.ts";

type LoadPage = typeof fetchProductHtml;
const invalidRequest = () =>
  new ScrapeError(
    422,
    "invalid_request",
    "Supply a product URL in the JSON 'url' field.",
  );

async function readUrl(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) throw invalidRequest();
  const decoder = new TextDecoder();
  let size = 0;
  let json = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 32 * 1024) {
        await reader.cancel();
        throw invalidRequest();
      }
      json += decoder.decode(value, { stream: true });
    }
    const input = JSON.parse(json + decoder.decode());
    if (
      typeof input?.url !== "string" || input.url.length === 0 ||
      input.url.length > 4096
    ) {
      throw invalidRequest();
    }
    return input.url.trim();
  } catch {
    throw invalidRequest();
  } finally {
    reader.releaseLock();
  }
}

function hash(key: string) {
  return createHash("sha256").update(key).digest();
}

export function createHandler(
  key: string | undefined,
  loadPage: LoadPage = fetchProductHtml,
) {
  const expectedKey = key?.trim() ? hash(key) : undefined;
  return async (request: Request): Promise<Response> => {
    const start = performance.now();
    let marketplace: Marketplace | null = null;
    let url: string | null = null;
    let product: Product | null = null;
    let error: { code: string; message: string } | null = null;
    let status = 200;
    const headers = new Headers({ "Cache-Control": "no-store" });

    try {
      if (request.method !== "POST") {
        headers.set("Allow", "POST");
        throw new ScrapeError(405, "method_not_allowed", "Use POST.");
      }
      if (!expectedKey) {
        throw new ScrapeError(
          503,
          "scraper_unavailable",
          "Scraping is unavailable.",
        );
      }
      const suppliedKey = request.headers.get("X-API-Key");
      if (!suppliedKey || !timingSafeEqual(expectedKey, hash(suppliedKey))) {
        headers.set("WWW-Authenticate", "APIKey");
        throw new ScrapeError(
          401,
          "unauthorized",
          "A valid API key is required.",
        );
      }
      const target = productUrl(await readUrl(request));
      marketplace = target.marketplace;
      const page = await loadPage(target.url, marketplace);
      product = extractProduct(page.html, marketplace);
      if (!product) {
        const name = marketplace === "tiktok" ? "TikTok Shop" : "Shopee";
        throw upstreamError(
          `The ${name} page did not contain product details.`,
        );
      }
      url = page.url;
    } catch (cause) {
      const failure = cause instanceof ScrapeError
        ? cause
        : upstreamError("Could not read the marketplace product.");
      status = failure.status;
      error = { code: failure.code, message: failure.message };
    }

    headers.set(
      "Server-Timing",
      `scrape;dur=${(performance.now() - start).toFixed(2)}`,
    );
    if (marketplace) {
      const expected = expectedFields[marketplace];
      const available = product
        ? expected.filter((field) => product[field] !== null)
        : [];
      headers.set(
        "X-Extraction-Completeness",
        `${available.length}/${expected.length}`,
      );
      if (available.length) {
        headers.set("X-Extraction-Fields", available.join(", "));
      }
    }
    return Response.json({ marketplace, url, product, error }, {
      status,
      headers,
    });
  };
}
