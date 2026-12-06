import assert from "node:assert/strict";
import { extractProduct } from "./extract.ts";
import { createHandler } from "./handler.ts";
import {
  fetchProductHtml,
  isPublicAddress,
  productUrl,
  readResponse,
} from "./outbound.ts";

const short = "https://vt.tokopedia.com/t/sample/";
const tiktok = "https://shop-id.tokopedia.com/view/product/123";
const shopee = "https://shopee.co.id/Test-i.123.456";
const shopeeHtml =
  '<script data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ==">' +
  JSON.stringify({
    initialState: {
      DOMAIN_CONTEXT: { data: { itemId: 456 } },
      item: {
        items: {
          "456": {
            name: "Jeans",
            image: "sample",
            description: "Denim",
            price: 10,
          },
        },
      },
    },
  }) + "</script>";

function wire(parts: string[]) {
  return {
    read(buffer: Uint8Array): Promise<number | null> {
      const part = parts.shift();
      if (part === undefined) return Promise.resolve(null);
      return Promise.resolve(
        new TextEncoder().encodeInto(part, buffer).written,
      );
    },
  };
}

Deno.test("reads chunked HTTPS responses and rejects oversized or truncated bodies", async () => {
  assert.deepEqual(
    await readResponse(wire([
      "HTTP/1.1 103 Early Hints\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n",
      "5\r\nhello\r\n",
      "6\r\n world\r\n0\r\n\r\n",
    ])),
    { status: 200, html: "hello world" },
  );
  assert.deepEqual(
    await readResponse(wire([
      "HTTP/1.1 302 Found\r\nLocation: /listing\r\nContent-Length: 5000\r\n\r\n",
    ])),
    { status: 302, location: "/listing" },
  );
  await assert.rejects(
    readResponse(wire([
      "HTTP/1.1 200 OK\r\nContent-Length: 5000000\r\n\r\n",
    ])),
    /exceeded the size limit/,
  );
  await assert.rejects(readResponse(wire([
    "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort",
  ])));
});

Deno.test("ports TikTok embedded JSON and description blocks", () => {
  const html = '<script id="__MODERN_ROUTER_DATA__">' + JSON.stringify({
    loaderData: {
      listing: {
        page_config: {
          components_map: [{
            component_data: {
              product_info: {
                title: "Jeans",
                price: { real_price: "Rp100.000", original_price: 120000 },
                images: [{ url_list: ["https://cdn.example.test/jeans.png"] }],
                desc_blocks: [{ type: "text", text: "Denim" }, {
                  type: "ul",
                  content: ["Blue"],
                }],
              },
            },
          }],
        },
      },
    },
  }) + "</script>";
  assert.deepEqual(extractProduct(html, "tiktok"), {
    name: "Jeans",
    price: "Rp100.000",
    original_price: "120000",
    image: "https://cdn.example.test/jeans.png",
    description: "Denim\n- Blue",
  });
});

Deno.test("ports Shopee and leaves both prices null", () => {
  assert.deepEqual(extractProduct(shopeeHtml, "shopee"), {
    name: "Jeans",
    image: "https://down-id.img.susercontent.com/file/sample",
    description: "Denim",
    price: null,
    original_price: null,
  });
  assert.equal(extractProduct("<title>Login</title>", "shopee"), null);
});

Deno.test("admits only supported HTTPS marketplace hosts", () => {
  for (const url of [short, tiktok, "https://vm.tiktok.com/abc/"]) {
    assert.equal(productUrl(url).marketplace, "tiktok");
  }
  for (
    const url of [
      shopee,
      "https://shp.ee/example",
      "https://s.shopee.co.id/example",
    ]
  ) assert.equal(productUrl(url).marketplace, "shopee");
  for (
    const url of [
      "http://shopee.co.id/a",
      "https://shopee.co.id:8443/a",
      "https://shopee.co.id@127.0.0.1/",
      "https://user@shopee.co.id/a",
      "https://shopee.co.id.example.test/a",
      "https://%73hopee.co.id/a",
      "https://shopee.co.id\\@example.test/a",
      "https://tk.tokopedia.com/abc/",
      "https://[::1]/",
      "https://169.254.169.254/",
      "https://shopee.co.id/a\nb",
    ]
  ) assert.throws(() => productUrl(url), { status: 400 }, url);
});

Deno.test("rejects nonpublic addresses and mixed DNS answers before connecting", async () => {
  for (
    const address of [
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "100.64.0.1",
      "192.0.2.1",
      "224.0.0.1",
      "::1",
      "::ffff:10.0.0.1",
      "fe80::1",
      "64:ff9b::a00:1",
      "2002:a00:100::",
      "2001:db8::1",
    ]
  ) assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicAddress("8.8.8.8"), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
  await assert.rejects(
    fetchProductHtml(new URL(shopee), "shopee", {
      resolve: () =>
        Promise.resolve([{ address: "8.8.8.8", family: 4 }, {
          address: "10.0.0.1",
          family: 4,
        }]),
      get: () => assert.fail("connection attempted with a mixed DNS answer"),
    }),
    /did not resolve exclusively to public addresses/,
  );
});

Deno.test("validates each redirect and uses the vetted address per hop", async () => {
  const connected: string[] = [];
  const page = await fetchProductHtml(new URL(short), "tiktok", {
    resolve: (
      host,
    ) =>
      Promise.resolve([{
        address: host.startsWith("vt.") ? "8.8.8.8" : "1.1.1.1",
        family: 4,
      }]),
    get: (url, address) => {
      connected.push(address);
      return Promise.resolve(
        url.href === short
          ? { status: 302, location: tiktok }
          : { status: 200, html: "" },
      );
    },
  });
  assert.equal(page.url, tiktok);
  assert.deepEqual(connected, ["8.8.8.8", "1.1.1.1"]);
  for (
    const location of [
      "//127.0.0.1/internal",
      shopee,
      "http://vt.tokopedia.com/t/sample/",
    ]
  ) {
    let resolutions = 0;
    await assert.rejects(
      fetchProductHtml(new URL(short), "tiktok", {
        resolve: () => {
          resolutions++;
          return Promise.resolve([{ address: "8.8.8.8", family: 4 }]);
        },
        get: () => Promise.resolve({ status: 302, location }),
      }),
      /outside its supported hosts/,
    );
    assert.equal(resolutions, 1);
  }
});

Deno.test("preserves the response envelope, requires authentication, and reports metrics", async () => {
  const key = crypto.randomUUID();
  const input = (secret?: string) =>
    new Request("http://localhost/marketplace-http", {
      method: "POST",
      headers: secret ? { "X-API-Key": secret } : {},
      body: JSON.stringify({ url: shopee }),
    });
  let calls = 0;
  const handler = createHandler(key, () => {
    calls++;
    return Promise.resolve({ url: shopee, html: shopeeHtml });
  });
  assert.equal((await createHandler(undefined)(input(key))).status, 503);
  assert.equal((await handler(input())).status, 401);
  assert.equal((await handler(input("wrong"))).status, 401);
  assert.equal(calls, 0);
  const response = await handler(input(key));
  assert.equal(calls, 1);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Extraction-Completeness"), "3/3");
  assert.match(
    response.headers.get("Server-Timing") ?? "",
    /^scrape;dur=\d+\.\d+$/,
  );
  assert.deepEqual(await response.json(), {
    marketplace: "shopee",
    url: shopee,
    product: extractProduct(shopeeHtml, "shopee"),
    error: null,
  });
  const blocked = await createHandler(key, () =>
    Promise.resolve({
      url: shopee,
      html: "<title>Login</title>",
    }))(input(key));
  assert.equal(blocked.status, 502);
  assert.equal(blocked.headers.get("X-Extraction-Completeness"), "0/3");
  assert.equal((await blocked.json()).product, null);
});
