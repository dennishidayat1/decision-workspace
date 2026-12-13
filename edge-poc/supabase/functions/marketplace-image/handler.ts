import { downloadImage } from "../_shared/marketplace-image.ts";

export function createMarketplaceImage(request: typeof fetch = fetch) {
  return async (incoming: Request): Promise<Response> => {
    if (incoming.method !== "GET") {
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET", "Cache-Control": "no-store" },
      });
    }
    const source = new URL(incoming.url).searchParams.get("url");
    try {
      const image = await downloadImage(
        source,
        "tokopedia",
        request,
        incoming.signal,
      );
      if (image) {
        return new Response(image.data, {
          headers: {
            "Content-Type": image.type,
            "Cache-Control": "public, max-age=1800",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
    } catch {
      /* A browser image error can trigger the authenticated recovery path. */
    }
    return new Response(null, {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  };
}
