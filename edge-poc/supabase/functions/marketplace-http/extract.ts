import { load } from "npm:cheerio@1.2.0/slim";

export type Marketplace = "tiktok" | "shopee";

export interface Product {
  name: string;
  price: string | null;
  original_price: string | null;
  image: string | null;
  description: string | null;
}

export const expectedFields: Record<Marketplace, (keyof Product)[]> = {
  tiktok: ["name", "price", "original_price", "image", "description"],
  shopee: ["name", "image", "description"],
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | null {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim() || null
    : null;
}

function tiktokProduct(raw: unknown): Product | null {
  for (const route of Object.values(record(record(raw).loaderData))) {
    const components = list(record(record(route).page_config).components_map);
    for (const component of components) {
      const product = record(
        record(record(component).component_data).product_info,
      );
      const name = text(product.title);
      if (!name) continue;
      const price = record(product.price);
      const firstImage = record(list(product.images)[0]);
      const description: string[] = [];
      for (const value of list(product.desc_blocks)) {
        const block = record(value);
        if (block.type === "text" && typeof block.text === "string") {
          description.push(block.text);
        } else if (block.type === "ul") {
          for (const item of list(block.content)) {
            if (typeof item === "string") description.push(`- ${item}`);
          }
        }
      }
      return {
        name,
        price: text(price.real_price),
        original_price: text(price.original_price),
        image: text(list(firstImage.url_list)[0]),
        description: text(description.join("\n")),
      };
    }
  }
  return null;
}

function shopeeProduct(raw: unknown): Product | null {
  const state = record(record(raw).initialState);
  const itemId = text(record(record(state.DOMAIN_CONTEXT).data).itemId);
  if (!itemId) return null;
  const item = record(record(record(state.item).items)[itemId]);
  const name = text(item.name);
  if (!name) return null;
  const image = text(item.image);
  return {
    name,
    price: null,
    original_price: null,
    image: image ? `https://down-id.img.susercontent.com/file/${image}` : null,
    description: text(item.description),
  };
}

export function extractProduct(
  html: string,
  marketplace: Marketplace,
): Product | null {
  const page = load(html);
  const selector = marketplace === "tiktok"
    ? "script#__MODERN_ROUTER_DATA__"
    : 'script[data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ=="]';
  const embedded = page(selector).first().text().trim();
  if (!embedded) return null;
  try {
    const raw: unknown = JSON.parse(embedded);
    return marketplace === "tiktok" ? tiktokProduct(raw) : shopeeProduct(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
