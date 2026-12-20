import assert from "node:assert/strict";
import { createWorkspaceMarketplace } from "./handler.ts";

const project = "https://workspace.test";
const render = "https://scraper.test/scrape";
const origin = "http://localhost:4200";
const owner = "11111111-1111-1111-1111-111111111111";
const decisionId = "22222222-2222-2222-2222-222222222222";
const optionId = "33333333-3333-3333-3333-333333333333";
const expectedUpdatedAt = "2026-12-10T10:30:01.123456Z";
const refresh = {
  action: "refreshImage",
  decisionId,
  optionId,
  expectedUpdatedAt,
};

function fixture(patch: {
  found?: boolean;
  thumbnail?: string;
  updatedAt?: string;
  outcome?: "conflict" | "lost";
  image?: string;
  imageResponse?: () => Response;
  uploadOk?: boolean;
} = {}) {
  const hits: string[] = [];
  let rpcBody: Record<string, unknown> | undefined;
  // deno-lint-ignore require-await -- match fetch and reject on assertion failure
  const fake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const key = headers.get("x-api-key");
    const auth = headers.get("authorization");
    const call = `${init?.method ?? "GET"} ${url.origin}${url.pathname}`;
    hits.push(call);
    assert.equal(init?.redirect, "error");
    if (url.pathname === "/auth/v1/user") {
      return auth === "Bearer user-session"
        ? Response.json({ id: owner })
        : new Response(null, { status: 401 });
    }
    if (url.pathname === "/rest/v1/DecisionOptions") {
      assert.equal(auth, "Bearer user-session");
      assert.equal(url.searchParams.get("DecisionId"), `eq.${decisionId}`);
      assert.equal(url.searchParams.get("Id"), `eq.${optionId}`);
      return Response.json(
        patch.found === false ? [] : [{
          Id: optionId,
          UpdatedAt: patch.updatedAt ?? "2026-12-10T10:30:01.123456+00:00",
          SourceUrl: "https://tk.tokopedia.com/item",
          ThumbnailUrl: patch.thumbnail,
          ImageUrl: "old",
        }],
      );
    }
    if (
      url.href === render || url.pathname === "/functions/v1/marketplace-http"
    ) {
      const tiktok = url.href !== render;
      assert.equal(key, tiktok ? "local-edge-key" : "local-render-key");
      assert.equal(auth, tiktok ? "Bearer user-session" : null);
      const body = JSON.parse(String(init?.body));
      assert.equal(
        body.url,
        tiktok
          ? "https://vt.tokopedia.com/t/example"
          : "https://tk.tokopedia.com/item",
      );
      return Response.json({
        marketplace: tiktok ? "tiktok" : "tokopedia",
        url: tiktok
          ? "https://shop.tiktok.com/item"
          : "https://www.tokopedia.com/shop/item",
        product: {
          name: "Fixture",
          description: "Description",
          price: "Rp100.000,50",
          image: patch.image ??
            (tiktok
              ? "https://p16.tiktokcdn.com/image.png"
              : "https://images.tokopedia-static.net/image.png"),
        },
      });
    }
    if (
      url.pathname.startsWith("/storage/v1/object/marketplace-images/imports/")
    ) {
      assert.equal(auth, "Bearer fixture-service-role");
      if (init?.method === "DELETE") return Response.json({});
      assert.equal(headers.get("x-upsert"), "false");
      assert.equal(headers.get("content-type"), "image/png");
      return new Response(null, {
        status: patch.uploadOk === false ? 500 : 201,
      });
    }
    if (url.pathname === "/rest/v1/rpc/workspace_set_option_image") {
      assert.equal(auth, "Bearer fixture-service-role");
      rpcBody = JSON.parse(String(init?.body));
      assert.equal(rpcBody?.p_owner_id, owner);
      assert.equal(rpcBody?.p_expected_updated_at, expectedUpdatedAt);
      assert.equal(rpcBody?.p_decision_id, decisionId);
      assert.equal(rpcBody?.p_option_id, optionId);
      if (patch.outcome === "conflict") {
        return Response.json({ code: "PT409" }, { status: 409 });
      }
      if (patch.outcome === "lost") {
        throw new TypeError("Simulated lost acknowledgement");
      }
      return Response.json({
        Id: optionId,
        UpdatedAt: "new-version",
        ImageUrl: rpcBody?.p_image_url,
        ThumbnailUrl: rpcBody?.p_image_url,
      });
    }
    assert.equal(auth, null);
    assert.equal(key, null);
    assert.match(
      url.hostname,
      /^(p16\.tiktokcdn\.com|p16-oec-sg\.ibyteimg\.com|images\.tokopedia-static\.net)$/,
    );
    return patch.imageResponse?.() ??
      new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
        headers: { "Content-Type": "image/png" },
      });
  };
  const handler = createWorkspaceMarketplace({
    supabaseUrl: project,
    allowedOrigins: [origin],
    anonKey: "fixture-anon",
    serviceRoleKey: "fixture-service-role",
    tiktokKey: "local-edge-key",
    scraperKey: "local-render-key",
    scraperUrl: render,
  }, fake);
  const send = (body: unknown, token = "user-session") =>
    handler(
      new Request(`${project}/functions/v1/workspace-marketplace`, {
        method: "POST",
        headers: { Origin: origin, Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
    );
  return { send, hits };
}

Deno.test("routes TikTok and Tokopedia to the existing upstreams and returns stored previews", async () => {
  for (
    const [url, sourceName] of [
      ["https://vt.tokopedia.com/t/example", "TikTok Shop"],
      ["https://tk.tokopedia.com/item", "Tokopedia"],
    ]
  ) {
    const { send, hits } = fixture();
    const response = await send({ action: "preview", url });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    const data = await response.json();
    assert.equal(data.sourceName, sourceName);
    assert.equal(data.price, 100000.5);
    assert.equal(data.currency, "IDR");
    assert.match(
      data.imageUrl,
      /\/storage\/v1\/object\/public\/marketplace-images\/imports\/[a-f0-9]+\.png$/,
    );
    assert.equal(hits.length, 4);
  }
});

Deno.test("authenticates, rejects untrusted URLs and preserves Shopee manual entry without scraping", async () => {
  const { send, hits } = fixture();
  assert.equal(
    (await send({ action: "preview", url: "https://shp.ee/item" }, "invalid"))
      .status,
    401,
  );
  const shopee = await send({ action: "preview", url: "https://shp.ee/item" });
  assert.equal(shopee.status, 422);
  assert.equal((await shopee.json()).code, "manual_entry_required");
  assert.equal(
    (await send({
      action: "preview",
      url: "https://tk.tokopedia.com.bad.test/item",
    })).status,
    400,
  );
  assert.equal(
    (await send({
      action: "preview",
      url: "https://tk.tokopedia.com:8443/item",
    })).status,
    400,
  );
  assert.ok(hits.every((hit) => hit.endsWith("/auth/v1/user")));
});

Deno.test("accepts only the observed additional TikTok image host", async () => {
  for (const host of ["p16-oec-sg.ibyteimg.com", "other.ibyteimg.com"]) {
    const { send, hits } = fixture({ image: `https://${host}/photo.png` });
    const response = await send({
      action: "preview",
      url: "https://vt.tokopedia.com/t/example",
    });
    const data = await response.json();
    if (host === "p16-oec-sg.ibyteimg.com") {
      assert.match(data.imageUrl, /marketplace-images\/imports\//);
    } else {
      assert.equal(data.imageUrl, undefined);
      assert.equal(hits.length, 2);
    }
  }
});

Deno.test("image download is bounded to trusted raster sources and preview tolerates storage failure", async () => {
  const preview = { action: "preview", url: "https://tk.tokopedia.com/item" };
  const external = fixture({ image: "https://127.0.0.1/image.png" });
  assert.equal(
    (await (await external.send(preview)).json()).imageUrl,
    undefined,
  );
  assert.equal(external.hits.length, 2);
  const vector = fixture({
    imageResponse: () =>
      new Response("<svg/>", { headers: { "Content-Type": "image/png" } }),
  });
  assert.equal((await vector.send(preview)).status, 200);
  assert.equal(vector.hits.length, 3);
  const storageDown = fixture({ uploadOk: false });
  assert.match(
    (await (await storageDown.send(preview)).json()).imageUrl,
    /^https:\/\/images\.tokopedia-static\.net\//,
  );
});

Deno.test("recovery checks RLS, exact version and thumbnail consent before scraping", async () => {
  for (
    const [patch, status, code] of [
      [{ found: false }, 404, "option_not_found"],
      [
        { updatedAt: "2026-12-10T10:30:01.123457+00:00" },
        409,
        "option_conflict",
      ],
      [{ thumbnail: "custom" }, 409, "thumbnail_confirmation_required"],
    ] as const
  ) {
    const { send, hits } = fixture(patch);
    const response = await send(refresh);
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
    assert.equal(hits.length, 2);
  }
  const { send } = fixture({ thumbnail: "custom" });
  const success = await send({ ...refresh, replaceThumbnail: true });
  assert.equal(success.status, 200);
  const option = await success.json();
  assert.equal(option.id, optionId);
  assert.equal(option.imageUrl, option.thumbnailUrl);
  assert.equal(option.updatedAt, "new-version");
});

Deno.test("cleans a rejected upload but preserves it when the database acknowledgement is lost", async () => {
  for (const outcome of ["conflict", "lost"] as const) {
    const { send, hits } = fixture({ outcome });
    const response = await send(refresh);
    assert.equal(response.status, outcome === "conflict" ? 409 : 503);
    assert.equal(
      hits.some((hit) => hit.startsWith("DELETE ")),
      outcome === "conflict",
    );
  }
});
