import assert from "node:assert/strict";
import { createMarketplaceImage } from "./handler.ts";

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const signed = "https://images.tokopedia-static.net/photo.png?v=1&sig=a%2Bb";

function imageRequest(url = signed, init?: RequestInit) {
  return new Request(
    `https://workspace.test/functions/v1/marketplace-image?url=${
      encodeURIComponent(url)
    }`,
    init,
  );
}

Deno.test("proxies the original signed CDN URL without forwarding browser credentials", async () => {
  const serve = createMarketplaceImage((url, init) => {
    assert.equal(String(url), signed);
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("referer"), "https://www.tokopedia.com/");
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("cookie"), null);
    assert.equal(headers.get("apikey"), null);
    return Promise.resolve(
      new Response(png, { headers: { "Content-Type": "image/png" } }),
    );
  });
  const response = await serve(imageRequest(signed, {
    headers: {
      Authorization: "Bearer test",
      Cookie: "test=cookie",
      apikey: "test",
    },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), png);
});

Deno.test("rejects non-Tokopedia sources and other methods before fetching", async () => {
  const serve = createMarketplaceImage(() => {
    assert.fail("Invalid input must not cause an upstream request");
  });
  for (
    const url of [
      "http://tokopedia-static.net/image.png",
      "https://127.0.0.1/a",
      "https://tokopedia-static.net.attacker.test/image.png",
      "https://u@tokopedia-static.net/a",
      "https://tokopedia-static.net:8443/a",
      "https://p16.tiktokcdn.com/photo.png",
    ]
  ) {
    assert.equal((await serve(imageRequest(url))).status, 404);
  }
  assert.equal(
    (await serve(imageRequest(signed, { method: "POST" }))).status,
    405,
  );
});

Deno.test("rejects redirects, oversized bodies and unsafe or disguised images", async () => {
  for (
    const upstream of [
      () => Response.redirect("https://127.0.0.1/secret"),
      () =>
        new Response(png, {
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(9 * 1024 * 1024),
          },
        }),
      () =>
        new Response("<svg/>", {
          headers: { "Content-Type": "image/svg+xml" },
        }),
      () =>
        new Response("<svg/>", { headers: { "Content-Type": "image/png" } }),
    ]
  ) {
    const response = await createMarketplaceImage(() =>
      Promise.resolve(upstream())
    )(imageRequest());
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});
