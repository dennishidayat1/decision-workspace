import {
  downloadImage,
  https,
  imageSource,
  readBytes,
} from "../_shared/marketplace-image.ts";

type Row = Record<string, unknown>;
type Fetch = typeof fetch;
type Marketplace = "tiktok" | "tokopedia" | "shopee";

export interface MarketplaceConfig {
  supabaseUrl: string;
  publicSupabaseUrl?: string;
  anonKey: string;
  serviceRoleKey: string;
  tiktokKey?: string;
  scraperUrl: string;
  scraperKey?: string;
  allowedOrigins: string[];
}

const hosts = {
  tiktok: [
    "tiktok.com",
    "www.tiktok.com",
    "shop.tiktok.com",
    "tiktokshop.com",
    "www.tiktokshop.com",
    "vt.tiktok.com",
    "vm.tiktok.com",
    "vt.tokopedia.com",
    "shop-id.tokopedia.com",
  ],
  tokopedia: [
    "tokopedia.com",
    "www.tokopedia.com",
    "m.tokopedia.com",
    "tk.tokopedia.com",
  ],
  shopee: ["shopee.co.id", "www.shopee.co.id", "s.shopee.co.id", "shp.ee"],
} satisfies Record<Marketplace, string[]>;
const labels = {
  tiktok: "TikTok Shop",
  tokopedia: "Tokopedia",
  shopee: "Shopee",
};
const bucket = "marketplace-images";
const id = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
class Problem extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function marketplace(url: URL): Marketplace | undefined {
  return (Object.keys(hosts) as Marketplace[]).find((name) =>
    hosts[name].includes(url.hostname)
  );
}

function str(value: unknown) {
  return typeof value === "string" ? value.trim() : undefined;
}

function price(value: unknown) {
  const match = /^(Rp\.?|IDR)?\s*(\d+(?:[.,]\d+)*)$/i.exec(str(value) ?? "");
  if (!match) return {};
  const formatted = match[2];
  if (
    match[1] && !/^(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d{1,2})?$/.test(formatted)
  ) return {};
  const normalized = match[1]
    ? formatted.replaceAll(".", "").replace(",", ".")
    : formatted;
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) return {};
  const amount = Number(normalized);
  return Number.isFinite(amount) && amount <= Number.MAX_SAFE_INTEGER
    ? { price: amount, currency: match[1] ? "IDR" : undefined }
    : {};
}

// Compare equivalent offset spellings without losing PostgreSQL microseconds.
function version(value: unknown) {
  const parts =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?(Z|[+-]\d{2}:\d{2})$/
      .exec(str(value) ?? "");
  if (!parts) return undefined;
  const seconds = Date.parse(parts[1] + parts[3]);
  return Number.isFinite(seconds)
    ? `${seconds}:${(parts[2] ?? "").replace(/0+$/, "")}`
    : undefined;
}

const conflict = () =>
  new Problem(
    409,
    "option_conflict",
    "This option changed. Reload it before trying again.",
  );
const storageFailure = () =>
  new Problem(
    502,
    "image_storage_failed",
    "Unable to save the marketplace image. Your current image was preserved.",
  );
const ambiguous = () =>
  new Problem(
    503,
    "image_update_failed",
    "Unable to update the option. Reload before trying again.",
  );

export function createWorkspaceMarketplace(
  config: MarketplaceConfig,
  request: Fetch = fetch,
) {
  const project = config.supabaseUrl.replace(/\/$/, "");
  const publicProject = (config.publicSupabaseUrl ?? project).replace(
    /\/$/,
    "",
  );
  const service = {
    apikey: config.serviceRoleKey,
    Authorization: `Bearer ${config.serviceRoleKey}`,
  };
  const call = (url: string | URL, options: RequestInit, timeout = 10_000) =>
    request(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
  const json = (
    body: unknown,
    headers: Record<string, string>,
  ): RequestInit => ({
    method: "POST",
    body: JSON.stringify(body),
    headers: { ...headers, "Content-Type": "application/json" },
  });

  async function scrape(
    url: URL,
    name: keyof typeof labels,
    caller: Record<string, string>,
  ) {
    const key = name === "tiktok" ? config.tiktokKey : config.scraperKey;
    if (!key) {
      throw new Problem(
        503,
        "scraper_unavailable",
        "Marketplace import is temporarily unavailable.",
      );
    }
    const endpoint = name === "tiktok"
      ? `${project}/functions/v1/marketplace-http`
      : config.scraperUrl;
    const headers = name === "tiktok"
      ? { ...caller, "X-API-Key": key }
      : { "X-API-Key": key };
    try {
      const response = await call(
        endpoint,
        json({ url: url.href }, headers),
        name === "tiktok" ? 20_000 : 95_000,
      );
      if (response.status === 504) {
        throw new Problem(
          504,
          "metadata_timeout",
          "The marketplace took too long to respond.",
        );
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Scrape failed");
      }
      const payload = JSON.parse(
        new TextDecoder().decode(await readBytes(response, 256 * 1024)),
      );
      if (payload.marketplace !== name || !str(payload.product?.name)) {
        throw new Error("Missing product");
      }
      const canonical = https(payload.url);
      return {
        product: payload.product as Row,
        canonicalUrl: canonical && marketplace(canonical) === name
          ? canonical.href
          : undefined,
      };
    } catch (error) {
      if (error instanceof Problem) throw error;
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Problem(
          504,
          "metadata_timeout",
          "The marketplace took too long to respond.",
        );
      }
      throw new Problem(
        502,
        "metadata_fetch_failed",
        "Unable to read the marketplace product page. Try again or enter the details manually.",
      );
    }
  }

  async function importImage(raw: unknown, name: keyof typeof labels) {
    try {
      const image = await downloadImage(raw, name, request);
      if (!image) return;
      const object = `${bucket}/imports/${
        crypto.randomUUID().replaceAll("-", "")
      }.${image.extension}`;
      const response = await call(`${project}/storage/v1/object/${object}`, {
        method: "POST",
        body: image.data,
        headers: {
          ...service,
          "Content-Type": image.type,
          "x-upsert": "false",
        },
      });
      await response.body?.cancel();
      if (response.ok) {
        return {
          object,
          url: `${publicProject}/storage/v1/object/public/${object}`,
        };
      }
    } catch { /* Preview can proceed without an imported image. */ }
  }

  async function option(
    optionId: string,
    headers: Record<string, string>,
    decisionId: string,
  ): Promise<Row | undefined> {
    const params = new URLSearchParams({
      Id: `eq.${optionId}`,
      select: "Id,UpdatedAt,SourceUrl,ThumbnailUrl,ImageUrl",
      limit: "1",
      DecisionId: `eq.${decisionId}`,
    });
    const response = await call(
      `${project}/rest/v1/DecisionOptions?${params}`,
      { headers },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Option lookup failed");
    }
    return (await response.json())[0];
  }

  async function refresh(
    input: Row,
    owner: string,
    caller: Record<string, string>,
  ) {
    const decisionId = str(input.decisionId);
    const optionId = str(input.optionId);
    const expected = version(input.expectedUpdatedAt);
    if (
      !decisionId || !optionId || !id.test(decisionId) || !id.test(optionId) ||
      !expected ||
      (input.replaceThumbnail !== undefined &&
        typeof input.replaceThumbnail !== "boolean")
    ) {
      throw new Problem(
        400,
        "invalid_request",
        "A decision, option and expected version are required.",
      );
    }
    const current = await option(optionId, caller, decisionId);
    if (!current) {
      throw new Problem(404, "option_not_found", "Option was not found.");
    }
    if (version(current.UpdatedAt) !== expected) throw conflict();
    if (!str(current.SourceUrl)) {
      throw new Problem(
        422,
        "source_url_missing",
        "This option has no saved marketplace source URL.",
      );
    }
    const url = https(current.SourceUrl);
    const name = url && marketplace(url);
    if (!url || !name) {
      throw new Problem(
        422,
        "source_url_unsupported",
        "The saved source is not a supported marketplace URL.",
      );
    }
    if (
      input.replaceThumbnail !== true && str(current.ThumbnailUrl) &&
      str(current.ThumbnailUrl) !== str(current.ImageUrl)
    ) {
      throw new Problem(
        409,
        "thumbnail_confirmation_required",
        "Confirm replacement of your current thumbnail.",
      );
    }
    const { product } = await scrape(url, name, caller);
    if (!str(product.image)) {
      throw new Problem(
        422,
        "metadata_image_missing",
        "The marketplace did not provide a usable image.",
      );
    }
    const image = await importImage(product.image, name);
    if (!image) throw storageFailure();
    let safeToDelete = false;
    try {
      const result = await call(
        `${project}/rest/v1/rpc/workspace_set_option_image`,
        json({
          p_owner_id: owner,
          p_decision_id: decisionId,
          p_option_id: optionId,
          p_expected_updated_at: input.expectedUpdatedAt,
          p_image_url: image.url,
        }, service),
      );
      if (result.ok) {
        const row = await result.json() as Row;
        return Object.fromEntries(
          Object.entries(row).map((
            [key, value],
          ) => [key[0].toLowerCase() + key.slice(1), value]),
        );
      }
      const error = await result.json();
      if (error.code === "PT409" || error.code === "PT404") {
        safeToDelete = true;
        if (error.code === "PT409") throw conflict();
        throw new Problem(404, "option_not_found", "Option was not found.");
      }
      throw new Error("Image RPC failed");
    } catch (error) {
      if (safeToDelete) throw error;
      // A transport failure can leave the update in flight. A read of the old
      // row would not prove that it is safe to delete the new object.
      throw ambiguous();
    } finally {
      if (safeToDelete) {
        try {
          const deleted = await call(
            `${project}/storage/v1/object/${image.object}`,
            { method: "DELETE", headers: service },
          );
          await deleted.body?.cancel();
        } catch { /* Cleanup failure cannot override the option result. */ }
      }
    }
  }

  return async (req: Request): Promise<Response> => {
    const headers = new Headers({
      "Cache-Control": "no-store",
      Vary: "Origin",
    });
    const origin = req.headers.get("Origin");
    if (origin && !config.allowedOrigins.includes(origin)) {
      return Response.json({ code: "origin_denied" }, { status: 403, headers });
    }
    if (origin) {
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set(
        "Access-Control-Allow-Headers",
        "authorization, apikey, content-type, x-client-info",
      );
      headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    try {
      if (req.method !== "POST") {
        throw new Problem(405, "method_not_allowed", "Use POST.");
      }
      if (!project || !config.anonKey || !config.serviceRoleKey) {
        throw new Problem(
          503,
          "unavailable",
          "Marketplace integration is unavailable.",
        );
      }
      const authorization = req.headers.get("Authorization") ?? "";
      if (!/^Bearer [^\s]+$/i.test(authorization)) {
        throw new Problem(401, "unauthorized", "Sign in to import a product.");
      }
      const caller = { apikey: config.anonKey, Authorization: authorization };
      const auth = await call(`${project}/auth/v1/user`, { headers: caller });
      if (!auth.ok) {
        await auth.body?.cancel();
        if (auth.status === 401 || auth.status === 403) {
          throw new Problem(
            401,
            "unauthorized",
            "Sign in to import a product.",
          );
        }
        throw new Problem(503, "unavailable", "Unable to verify the session.");
      }
      const user = await auth.json();
      if (!id.test(user.id) || user.is_anonymous === true) {
        throw new Problem(
          401,
          "unauthorized",
          "A signed-in account is required.",
        );
      }
      let input: Row;
      try {
        input = JSON.parse(
          new TextDecoder().decode(await readBytes(req, 16 * 1024)),
        );
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw new Error();
        }
      } catch {
        throw new Problem(
          400,
          "invalid_request",
          "Supply a marketplace action and its parameters.",
        );
      }

      if (input.action === "refreshImage") {
        return Response.json(await refresh(input, user.id, caller), {
          headers,
        });
      }
      const url = https(input.url);
      const name = url && marketplace(url);
      if (input.action !== "preview" || !url || !name) {
        throw new Problem(
          400,
          "invalid_url",
          "Supply a supported product URL.",
        );
      }
      const { product, canonicalUrl } = await scrape(url, name, caller).catch(
        (error) => {
          if (name === "shopee" && error instanceof Problem) {
            throw new Problem(
              422,
              "manual_entry_required",
              "Enter this Shopee product manually.",
            );
          }
          throw error;
        },
      );
      const image = await importImage(product.image, name);
      return Response.json({
        sourceUrl: url.href,
        canonicalUrl,
        sourceName: labels[name],
        title: str(product.name),
        description: str(product.description),
        imageUrl: image?.url ?? imageSource(product.image, name)?.href,
        ...price(product.price),
      }, { headers });
    } catch (error) {
      const p = error instanceof Problem ? error : new Problem(
        503,
        "unavailable",
        "Marketplace integration is unavailable. Try again.",
      );
      return Response.json({ code: p.code, message: p.message }, {
        status: p.status,
        headers,
      });
    }
  };
}
