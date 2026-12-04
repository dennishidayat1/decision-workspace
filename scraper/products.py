"""Marketplace extraction using the selectors and JSON paths from the Scrapling POC."""

import asyncio
import json
from urllib.parse import urljoin, urlsplit

from curl_cffi import CurlOpt
from curl_cffi.requests import AsyncSession
from pydantic import BaseModel
from scrapling import Selector
from scrapling.fetchers import AsyncStealthySession

from outbound import UnsafeDestination, browser_proxy, product_url, public_addresses


class UpstreamError(Exception):
    pass


class Product(BaseModel):
    name: str
    price: str | None = None
    original_price: str | None = None
    image: str | None = None
    description: str | None = None


def clean_text(value: object) -> str | None:
    if isinstance(value, (str, int, float)) and not isinstance(value, bool):
        return str(value).strip() or None
    return None


def make_product(name, price=None, original_price=None, image=None, description=None) -> Product:
    name = clean_text(name)
    if not name:
        raise UpstreamError("The marketplace page did not contain product details.")
    return Product(name=name, price=clean_text(price), original_price=clean_text(original_price),
                   image=clean_text(image), description=clean_text(description))


def tiktok_product(page: Selector) -> Product:
    raw = page.css("#__MODERN_ROUTER_DATA__::text").get()
    for route in json.loads(raw or "{}").get("loaderData", {}).values():
        if not isinstance(route, dict):
            continue
        components = (route.get("page_config") or {}).get("components_map") or []
        for component in components:
            product = (component.get("component_data") or {}).get("product_info")
            if not product or not product.get("title"):
                continue
            price = product.get("price") or {}
            images = product.get("images") or []
            urls = (images[0].get("url_list") or []) if images else []
            description = []
            for block in product.get("desc_blocks") or []:
                if block.get("type") == "text" and block.get("text"):
                    description.append(block["text"])
                elif block.get("type") == "ul":
                    description.extend(f"- {item}" for item in block.get("content") or [])
            return make_product(product["title"], price.get("real_price"), price.get("original_price"),
                                urls[0] if urls else None, "\n".join(description))
    raise UpstreamError("The TikTok Shop page did not contain product details.")


def shopee_product(page: Selector) -> Product:
    raw = page.css('script[data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ=="]::text').get()
    if not raw:
        raise UpstreamError("The Shopee page did not contain product details.")
    state = json.loads(raw)["initialState"]
    item_id = state["DOMAIN_CONTEXT"]["data"]["itemId"]
    item = state["item"]["items"][str(item_id)]
    image = "https://down-id.img.susercontent.com/file/" + item["image"] if item.get("image") else None
    return make_product(item.get("name"), image=image, description=item.get("description"))


def tokopedia_product(page: Selector) -> Product:
    return make_product(
        page.css("h1::text").get(),
        page.css('[data-testid="lblPDPDetailProductPrice"]::text').get(),
        page.css('[data-testid="lblPDPDetailOriginalPrice"]::text').get(),
        page.css('meta[property="og:image"]::attr(content)').get(),
        "\n".join(page.css('[data-testid="lblPDPDescriptionProduk"] ::text').getall()),
    )


async def http_product_page(url: str, marketplace: str) -> tuple[str, Selector | None]:
    for _ in range(6):
        url, _, host = product_url(url, marketplace)
        if (marketplace == "tokopedia" and host != "tk.tokopedia.com"
                and not urlsplit(url).path.startswith("/t/")):
            return url, None  # Only the short-link hops need the HTTP client for Tokopedia.
        ips = await public_addresses(host)
        curl_addresses = ",".join(f"[{ip}]" if ":" in ip else ip for ip in ips)
        # Use Scrapling's HTTP transport directly so we can pin DNS and bound the body,
        # then pass the HTML to Scrapling's Selector. TLS still verifies the original host.
        async with AsyncSession(
            impersonate="chrome",
            timeout=8,
            trust_env=False,
            curl_options={
                CurlOpt.PROXY: b"",
                CurlOpt.RESOLVE: [f"{host}:443:{curl_addresses}".encode("ascii")],
                CurlOpt.MAXFILESIZE_LARGE: 4 * 1024 * 1024,
            },
        ) as session:
            response = await session.get(url, allow_redirects=False)
        if response.status_code in {301, 302, 303, 307, 308}:
            location = response.headers.get("location")
            if not location:
                raise UpstreamError("The marketplace returned a redirect without a destination.")
            # Validate the raw reference before urljoin can strip controls.
            if any(ord(c) <= 32 or ord(c) == 127 or c == "\\" for c in location):
                raise UnsafeDestination("The marketplace returned an invalid redirect.")
            url = urljoin(url, location)
            continue
        if not 200 <= response.status_code < 300:
            raise UpstreamError(f"The marketplace returned HTTP {response.status_code}.")
        if marketplace == "tokopedia":
            raise UpstreamError("The Tokopedia short link did not redirect to a product page.")
        return url, Selector(content=response.content, url=url, encoding=response.encoding)
    raise UpstreamError("The marketplace link exceeded the redirect limit.")


async def browser_product_page(url: str, proxy: str) -> Selector:
    async with AsyncStealthySession(
        headless=True,
        network_idle=True,
        disable_resources=True,
        timeout=45_000,
        retries=1,
        block_webrtc=True,
        additional_args={"service_workers": "block", "device_scale_factor": 1,
                         "viewport": {"width": 1024, "height": 768}},
        extra_flags=[
            f"--proxy-server={proxy}",
            "--proxy-bypass-list=<-loopback>",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
            "--disable-quic",
            "--renderer-process-limit=2",
        ],
    ) as browser:
        page = await browser.fetch(url, wait_selector="h1")
    if not 200 <= page.status < 300:
        raise UpstreamError(f"Tokopedia returned HTTP {page.status}.")
    product_url(page.url, "tokopedia")
    return page


async def scrape(url: str, marketplace: str) -> tuple[str, Product]:
    async with asyncio.timeout(60 if marketplace == "tokopedia" else 18):
        url, page = await http_product_page(url, marketplace)
        if marketplace == "tokopedia":
            async with browser_proxy() as proxy:
                page = await browser_product_page(url, proxy)
            return product_url(page.url, marketplace)[0], tokopedia_product(page)
        extractor = tiktok_product if marketplace == "tiktok" else shopee_product
        return url, extractor(page)
