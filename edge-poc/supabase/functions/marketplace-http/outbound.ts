import { Buffer } from "node:buffer";
import { lookup } from "node:dns/promises";
import { HTTPParser } from "npm:http-parser-js@0.5.10";
import ipaddr from "npm:ipaddr.js@2.5.0";
import type { Marketplace } from "./extract.ts";

const tiktok = new Set([
  "tiktok.com",
  "www.tiktok.com",
  "shop.tiktok.com",
  "tiktokshop.com",
  "www.tiktokshop.com",
  "vt.tiktok.com",
  "vm.tiktok.com",
  "vt.tokopedia.com",
  "shop-id.tokopedia.com",
]);
const shopee = new Set([
  "shopee.co.id",
  "www.shopee.co.id",
  "s.shopee.co.id",
  "shp.ee",
]);
const redirects = new Set([301, 302, 303, 307, 308]);
// deno-lint-ignore no-control-regex
const unsafeCharacters = /[\x00-\x20\x7f\\]/;
const maxHtmlBytes = 4 * 1024 * 1024;

export class ScrapeError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function upstreamError(message: string): ScrapeError {
  return new ScrapeError(502, "upstream_error", message);
}

export function productUrl(
  input: string,
): { url: URL; marketplace: Marketplace } {
  // Check the raw authority before the URL parser can normalize it.
  const authority = /^https:\/\/([a-z0-9.-]+)(?::443)?(?:[/?#]|$)/i.exec(input);
  if (input.length > 4096 || unsafeCharacters.test(input) || !authority) {
    throw new ScrapeError(
      400,
      "invalid_url",
      "Use an HTTPS TikTok Shop or Shopee Indonesia product URL.",
    );
  }
  const host = authority[1].toLowerCase();
  const marketplace = tiktok.has(host)
    ? "tiktok"
    : shopee.has(host)
    ? "shopee"
    : null;
  if (!marketplace) {
    throw new ScrapeError(
      400,
      "invalid_url",
      "Use an HTTPS TikTok Shop or Shopee Indonesia product URL.",
    );
  }
  const url = new URL(input);
  url.hash = "";
  return { url, marketplace };
}

function redirectUrl(base: URL, location: string, expected: Marketplace): URL {
  if (unsafeCharacters.test(location)) {
    throw upstreamError("The marketplace returned an invalid redirect.");
  }
  try {
    const absolute = /^[a-z][a-z\d+.-]*:/i.test(location)
      ? location
      : location.startsWith("//")
      ? `https:${location}`
      : new URL(location, base).href;
    const { url, marketplace } = productUrl(absolute);
    if (marketplace === expected) return url;
  } catch {
    // Only supported HTTPS destinations for the same marketplace can be followed.
  }
  throw upstreamError(
    "The marketplace redirected outside its supported hosts.",
  );
}

export function isPublicAddress(address: string): boolean {
  if (!ipaddr.isValid(address) || address.includes("%")) return false;
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast") return false;
  if (ip instanceof ipaddr.IPv4) return true;
  // Restrict IPv6 to global unicast and exclude special ranges classified by ipaddr.
  return ip.match(new ipaddr.IPv6([0x2000, 0, 0, 0, 0, 0, 0, 0]), 3);
}

interface Addresses {
  address: string;
  family: number;
}
interface Hop {
  status: number;
  location?: string;
  html?: string;
}
interface Transport {
  resolve(host: string, signal: AbortSignal): Promise<Addresses[]>;
  get(url: URL, address: string, signal: AbortSignal): Promise<Hop>;
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    operation.then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function resolve(host: string, signal: AbortSignal): Promise<Addresses[]> {
  return abortable(lookup(host, { all: true }), signal);
}

export async function readResponse(
  connection: Pick<Deno.Conn, "read">,
): Promise<Hop> {
  const parser = new HTTPParser("RESPONSE");
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  const buffer = Buffer.alloc(16 * 1024);
  let bytes = 0;
  let wireBytes = 0;
  let status = 0;
  let location: string | undefined;
  let complete = false;

  parser[HTTPParser.kOnHeadersComplete] = (info) => {
    if (complete) {
      throw upstreamError(
        "The marketplace returned an unexpected second response.",
      );
    }
    status = info.statusCode;
    if (status >= 100 && status < 200 && status !== 101) return 1;
    const headers = new Headers();
    for (let i = 0; i < info.headers.length; i += 2) {
      headers.append(info.headers[i], info.headers[i + 1]);
    }
    location = headers.get("location") ?? undefined;
    if (status < 200 || status >= 300) return 2;
    const encoding = headers.get("content-encoding");
    if (encoding && encoding.toLowerCase() !== "identity") {
      throw upstreamError(
        "The marketplace returned an unsupported content encoding.",
      );
    }
    if (Number(headers.get("content-length")) > maxHtmlBytes) {
      throw upstreamError("The marketplace page exceeded the size limit.");
    }
  };
  parser[HTTPParser.kOnBody] = (chunk, offset, length) => {
    bytes += length;
    if (bytes > maxHtmlBytes) {
      throw upstreamError("The marketplace page exceeded the size limit.");
    }
    chunks.push(
      decoder.decode(chunk.subarray(offset, offset + length), { stream: true }),
    );
  };
  parser[HTTPParser.kOnMessageComplete] = () => {
    complete = status === 101 || status >= 200;
  };

  while (!complete) {
    const size = await connection.read(buffer);
    // Bound framing bytes as well as the HTML, including incomplete chunk headers.
    wireBytes += size ?? 0;
    if (wireBytes > maxHtmlBytes + 256 * 1024) {
      throw upstreamError("The marketplace page exceeded the size limit.");
    }
    const result = size === null
      ? parser.finish()
      : parser.execute(buffer, 0, size);
    if (result instanceof Error) throw result;
    if (size === null) break;
  }
  if (!complete) {
    throw upstreamError(
      "The marketplace returned an incomplete HTTP response.",
    );
  }
  return status >= 200 && status < 300
    ? { status, html: chunks.join("") + decoder.decode() }
    : { status, location };
}

async function get(
  url: URL,
  address: string,
  signal: AbortSignal,
): Promise<Hop> {
  let connection: Deno.Conn | undefined;
  const close = () => {
    try {
      connection?.close();
    } catch {
      // The connection may already have been closed on abort.
    }
  };
  signal.throwIfAborted();
  signal.addEventListener("abort", close, { once: true });
  try {
    const opening = (async () => {
      // Edge's Node HTTPS adapter cannot override SNI. Upgrade a pinned TCP socket instead.
      const tcp = await Deno.connect({ hostname: address, port: 443 });
      connection = tcp;
      signal.throwIfAborted();
      const tls = await Deno.startTls(tcp, {
        hostname: url.hostname,
        alpnProtocols: ["http/1.1"],
      });
      connection = tls;
      signal.throwIfAborted();
      return tls;
    })().catch((error) => {
      close();
      throw error;
    });
    const tls = await abortable(opening, signal);
    const request = new TextEncoder().encode([
      `GET ${url.pathname}${url.search} HTTP/1.1`,
      `Host: ${url.hostname}`,
      "User-Agent: DecisionWorkspace-MarketplacePOC/1.0",
      "Accept: text/html,application/xhtml+xml",
      "Accept-Encoding: identity",
      "Connection: close",
      "",
      "",
    ].join("\r\n"));
    let written = 0;
    while (written < request.length) {
      written += await tls.write(request.subarray(written));
    }
    return await readResponse(tls);
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

export async function fetchProductHtml(
  input: URL,
  marketplace: Marketplace,
  transport: Transport = { resolve, get },
): Promise<{ url: string; html: string }> {
  let url = productUrl(input.href).url;
  const deadline = AbortSignal.timeout(18_000);
  for (let hop = 0; hop <= 5; hop++) {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(8_000)]);
    let response: Hop;
    try {
      const addresses = await transport.resolve(url.hostname, signal);
      if (
        !addresses.length ||
        addresses.some(({ address }) => !isPublicAddress(address))
      ) {
        throw upstreamError(
          "The marketplace host did not resolve exclusively to public addresses.",
        );
      }
      const address = addresses.find(({ family }) => family === 4) ??
        addresses[0];
      response = await transport.get(url, address.address, signal);
    } catch (error) {
      if (signal.aborted) {
        throw new ScrapeError(
          504,
          "upstream_timeout",
          "The marketplace took too long to respond.",
        );
      }
      if (error instanceof ScrapeError) throw error;
      throw upstreamError("Could not connect to or read the marketplace page.");
    }
    if (redirects.has(response.status)) {
      if (!response.location) {
        throw upstreamError(
          "The marketplace returned a redirect without a destination.",
        );
      }
      if (hop === 5) {
        throw upstreamError(
          "The marketplace link exceeded the redirect limit.",
        );
      }
      url = redirectUrl(url, response.location, marketplace);
    } else if (
      response.status >= 200 && response.status < 300 &&
      response.html !== undefined
    ) {
      return { url: url.href, html: response.html };
    } else {
      throw upstreamError(`The marketplace returned HTTP ${response.status}.`);
    }
  }
  throw upstreamError("The marketplace link exceeded the redirect limit.");
}
