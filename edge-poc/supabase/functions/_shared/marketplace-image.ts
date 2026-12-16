type ImageMarketplace = "tiktok" | "tokopedia" | "shopee";

const cdn = {
  tiktok: ["tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com"],
  tokopedia: ["tokopedia-static.net"],
};
const maxImageBytes = 8 * 1024 * 1024;
const raster = {
  "image/jpeg": {
    ext: "jpg",
    matches: (b: number[]) => b[0] === 255 && b[1] === 216 && b[2] === 255,
  },
  "image/png": {
    ext: "png",
    matches: (b: number[]) =>
      [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => b[i] === v),
  },
  "image/gif": {
    ext: "gif",
    matches: (b: number[]) => /^GIF8[79]a/.test(String.fromCharCode(...b)),
  },
  "image/webp": {
    ext: "webp",
    matches: (b: number[]) => /^RIFF....WEBP/s.test(String.fromCharCode(...b)),
  },
  "image/avif": {
    ext: "avif",
    matches: (b: number[]) =>
      /^....ftypavi[fs]/s.test(String.fromCharCode(...b)),
  },
};

export function https(value: unknown): URL | undefined {
  if (
    typeof value !== "string" || value.length > 4096 ||
    // deno-lint-ignore no-control-regex -- reject control characters before URL normalization
    /[\\\x00-\x20]/.test(value.trim())
  ) return;
  try {
    const url = new URL(value.trim());
    if (
      url.protocol === "https:" && !url.username && !url.password && !url.port
    ) return url;
  } catch { /* Invalid source. */ }
}

export function imageSource(raw: unknown, name: ImageMarketplace) {
  const url = https(raw);
  if (!url) return;
  if (name === "shopee") {
    return url.hostname === "down-id.img.susercontent.com" &&
        /^\/file\/[A-Za-z0-9_-]+$/.test(url.pathname)
      ? url
      : undefined;
  }
  if (name === "tiktok" && url.hostname === "p16-oec-sg.ibyteimg.com") {
    return url;
  }
  return cdn[name].some((domain) =>
      url.hostname === domain || url.hostname.endsWith(`.${domain}`)
    )
    ? url
    : undefined;
}

export async function readBytes(response: Request | Response, max: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get("content-length")) > max) {
      throw new Error("Body too large");
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new Error("Body too large");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

export async function downloadImage(
  raw: unknown,
  marketplace: ImageMarketplace,
  request: typeof fetch,
  signal?: AbortSignal,
) {
  const url = imageSource(raw, marketplace);
  if (!url) return;
  const timeout = AbortSignal.timeout(10_000);
  const headers: Record<string, string> = {
    Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif",
  };
  if (marketplace === "tokopedia") {
    headers.Referer = "https://www.tokopedia.com/";
  }
  const response = await request(url, {
    headers,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const type =
    response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() ??
      "";
  if (!response.ok || !Object.hasOwn(raster, type)) {
    await response.body?.cancel();
    return;
  }
  const format = raster[type as keyof typeof raster];
  const data = await readBytes(response, maxImageBytes);
  if (!format.matches([...data.subarray(0, 12)])) return;
  return { type, data, extension: format.ext };
}
