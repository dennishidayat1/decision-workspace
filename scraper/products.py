"""Marketplace extraction using the selectors and JSON paths from the Scrapling POC."""

import asyncio
import json
import logging
import os
import re
from pathlib import Path
from time import monotonic
from urllib.parse import urljoin, urlsplit

from curl_cffi import CurlECode, CurlOpt
from curl_cffi.requests import AsyncSession
from curl_cffi.requests.exceptions import RequestException
from patchright._impl._errors import TargetClosedError
from pydantic import BaseModel
from scrapling import Selector
from scrapling.fetchers import AsyncStealthySession

from outbound import UnsafeDestination, browser_proxy, product_url, public_addresses


logger = logging.getLogger("uvicorn.error")
TOKOPEDIA_PRICE = '[data-testid="lblPDPDetailProductPrice"]'
TOKOPEDIA_DESCRIPTION = '[data-testid="lblPDPDescriptionProduk"]'
TOKOPEDIA_DETAILS = f"body:has(h1) :is({TOKOPEDIA_PRICE}, {TOKOPEDIA_DESCRIPTION})"
TOKOPEDIA_OUTAGE = "Ada gangguan di rumah Toped"
TOKOPEDIA_READY = f'{TOKOPEDIA_DETAILS}, #zeus-root :text-is("{TOKOPEDIA_OUTAGE}")'
SHOPEE_STATE = 'script[data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ=="]'
SHOPEE_IMAGE = re.compile(r"https://down-id\.img\.susercontent\.com/file/[A-Za-z0-9_-]+")


class UpstreamError(Exception):
    def __init__(self, message: str, reason: str = "missing_product"):
        super().__init__(message)
        self.reason = reason


class MarketplaceDnsTimeout(TimeoutError):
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
    if not raw and clean_text(page.css("title::text").get()) == "Security Check":
        raise UpstreamError("The TikTok Shop page did not contain product details.", "security_check")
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


def idr_price(value: object, currency: object) -> str | None:
    amount = clean_text(value)
    if currency in ("IDR", "Rp") and amount and re.fullmatch(r"[1-9][0-9]{0,14}(?:\.0{1,2})?", amount):
        return "Rp" + amount.split(".")[0]
    return None


def public_idr_price(page: Selector, field: str) -> str | None:
    amount = page.css(f'meta[property="product:{field}:amount"]::attr(content)').get()
    currency = page.css(f'meta[property="product:{field}:currency"]::attr(content)').get()
    return idr_price(amount, currency)


def shopee_ids(url: object) -> tuple[str, str] | None:
    if not isinstance(url, str):
        return None
    try:
        path = urlsplit(product_url(url, "shopee")[0]).path.rstrip("/")
    except UnsafeDestination:
        return None
    match = re.search(r"-i\.([0-9]+)\.([0-9]+)$", path) or re.fullmatch(r"/product/([0-9]+)/([0-9]+)", path)
    return match.groups() if match else None


def shopee_schema(page: Selector) -> dict:
    # Never borrow an offer from a recommendation or a different seller.
    expected = shopee_ids(page.url)
    if not expected:
        return {}
    for raw in page.css('script[type="application/ld+json"]::text').getall():
        try:
            data = json.loads(raw)
        except (ValueError, RecursionError):
            continue
        if isinstance(data, dict) and isinstance(data.get("@graph"), list):
            data = data["@graph"]
        for node in data if isinstance(data, list) else [data]:
            if not isinstance(node, dict) or node.get("@type") != "Product":
                continue
            if shopee_ids(node.get("url")) == expected:
                return node
    return {}


def shopee_prices(page: Selector, schema: dict) -> tuple[str | None, str | None]:
    regular = public_idr_price(page, "price")
    sale = public_idr_price(page, "sale_price")
    if sale and regular and int(sale[2:]) < int(regular[2:]):
        return sale, regular
    current = regular or sale
    offer = schema.get("offers")
    if not isinstance(offer, dict) or offer.get("@type") != "Offer" or "validForMemberTier" in offer:
        return current, None
    if "url" in offer and shopee_ids(offer["url"]) != shopee_ids(page.url):
        return current, None
    current = current or idr_price(offer.get("price"), offer.get("priceCurrency"))
    specs = offer.get("priceSpecification")
    original = None
    for spec in specs if isinstance(specs, list) else [specs]:
        if not isinstance(spec, dict) or "validForMemberTier" in spec:
            continue
        amount = idr_price(spec.get("price"), spec.get("priceCurrency"))
        if "priceType" not in spec:
            current = current or amount
        elif spec["priceType"] in ("https://schema.org/StrikethroughPrice", "https://schema.org/ListPrice"):
            original = amount
    if current and original and int(original[2:]) > int(current[2:]):
        return current, original
    return current, None


def shopee_preview(page: Selector) -> Product | None:
    """Accept only a listing-specific public card, never site-wide or promotional copy."""
    expected = shopee_ids(page.url)
    canonical = page.css('meta[property="og:url"]::attr(content)').get()
    if not expected or shopee_ids(canonical) != expected:
        return None
    title = page.css('meta[property="og:title"]::attr(content)').get() or ""
    image = page.css('meta[property="og:image"]::attr(content)').get() or ""
    match = re.fullmatch(r"Jual (.+) \| Shopee Indonesia", title.strip())
    if not match or not clean_text(match[1]) or not SHOPEE_IMAGE.fullmatch(image):
        return None
    price, original = shopee_prices(page, {})
    return make_product(match[1], price, original, image)


def shopee_product(page: Selector) -> Product:
    raw = page.css(f"{SHOPEE_STATE}::text").get()
    schema = shopee_schema(page)
    item = {}
    if raw:
        try:
            state = json.loads(raw)["initialState"]
            item_id = str(state["DOMAIN_CONTEXT"]["data"]["itemId"])
            entry = state["item"]["items"][item_id]
            expected = shopee_ids(page.url)
            if isinstance(entry, dict):
                seller = clean_text(entry.get("shop_id") or entry.get("shopid"))
                if not expected or (expected[1] == item_id and seller in (None, expected[0])):
                    item = entry
        except (KeyError, TypeError, ValueError, RecursionError):
            pass  # A matching public Product node may still be available.
    name = clean_text(item.get("name")) or clean_text(item.get("title")) or schema.get("name")
    if not clean_text(name):
        if not raw:
            preview = shopee_preview(page)
            if preview:
                return preview
        reason = "invalid_product_state" if raw else "missing_product_state"
        raise UpstreamError("The Shopee page did not contain product details.", reason)
    image = schema.get("image")
    if isinstance(image, list):
        image = image[0] if image else None
    if isinstance(image, dict):
        image = image.get("url")
    images = item.get("images")
    file_id = item.get("image") or (images[0] if isinstance(images, list) and images else None)
    if file_id:
        image = f"https://down-id.img.susercontent.com/file/{file_id}"
    if not isinstance(image, str) or not SHOPEE_IMAGE.fullmatch(image):
        image = None
    price, original = shopee_prices(page, schema)
    return make_product(name, price, original, image, item.get("description") or schema.get("description"))


def tokopedia_product(page: Selector) -> Product:
    price = clean_text("".join(page.css(f"{TOKOPEDIA_PRICE} ::text").getall()))
    if not price and page.css('meta[property="og:type"][content="product"]'):
        price = public_idr_price(page, "price")
    description = "\n".join(page.css(f"{TOKOPEDIA_DESCRIPTION} ::text").getall())
    if not clean_text(price) and not clean_text(description):
        raise UpstreamError("The Tokopedia page did not contain product details.")
    return make_product(
        page.xpath("normalize-space((//h1)[1])").get(),
        price,
        "".join(page.css('[data-testid="lblPDPDetailOriginalPrice"] ::text').getall()),
        page.css('meta[property="og:image"]::attr(content)').get(),
        description,
    )


def check_access(page: Selector, url: str) -> None:
    title = (page.css("title::text").get() or "").strip().lower()
    path = urlsplit(url).path.lower()
    if title in {"security check", "access denied", "captcha"} or path.startswith(("/verify/", "/captcha/")):
        raise UpstreamError("The marketplace requires verification.", "security_check")
    if path.startswith(("/buyer/login", "/login")) or page.css('input[type="password"]'):
        raise UpstreamError("The marketplace requires sign-in.", "login_required")


async def http_product_page(url: str, marketplace: str, *, final_attempt: bool = False) -> tuple[str, Selector | None]:
    landing_ids = None
    for hop in range(6):
        url, _, host = product_url(url, marketplace)
        if landing_ids and shopee_ids(url) != landing_ids:
            raise UpstreamError("The Shopee listing changed during navigation.", "listing_mismatch")
        tokopedia_listing = (marketplace == "tokopedia" and host != "tk.tokopedia.com"
                              and not urlsplit(url).path.startswith("/t/"))
        try:
            ips = await public_addresses(host)
        except TimeoutError as error:
            raise MarketplaceDnsTimeout from error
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
            try:
                response = await session.get(url, allow_redirects=False)
            except RequestException as error:
                # A navigation can still succeed after a transport-level stream reset.
                status = getattr(error.response, "status_code", 0)
                if status >= 300:
                    raise UpstreamError(f"The marketplace returned HTTP {status}.", f"http_{status}") from error
                if tokopedia_listing and error.code in (CurlECode.HTTP2_STREAM, CurlECode.OPERATION_TIMEDOUT):
                    logger.info("tokopedia listing transport=%d", error.code)
                    if final_attempt:
                        if error.code == CurlECode.OPERATION_TIMEDOUT:
                            raise TimeoutError from error
                        raise UpstreamError("Tokopedia closed the connection.", "stream_reset") from error
                    return url, None
                raise
        if response.status_code in {301, 302, 303, 307, 308}:
            location = response.headers.get("location")
            if not location:
                raise UpstreamError("The marketplace returned a redirect without a destination.", "missing_redirect")
            # Validate the raw reference before urljoin can strip controls.
            if any(ord(c) <= 32 or ord(c) == 127 or c == "\\" for c in location):
                raise UnsafeDestination("The marketplace returned an invalid redirect.")
            url = urljoin(url, location)
            continue
        if not 200 <= response.status_code < 300:
            raise UpstreamError(
                f"The marketplace returned HTTP {response.status_code}.", f"http_{response.status_code}",
            )
        if marketplace == "tokopedia" and not tokopedia_listing:
            raise UpstreamError(
                "The Tokopedia short link did not redirect to a product page.", "short_link_no_redirect",
            )
        page = Selector(content=response.content, url=url, encoding=response.encoding)
        if marketplace in {"tokopedia", "shopee"}:
            check_access(page, url)
        if marketplace == "shopee":
            path = urlsplit(url).path
            landing = re.fullmatch(r"/opaanlp/([1-9][0-9]{0,19})/([1-9][0-9]{0,19})/?", path)
            requires_js = bool(page.xpath(
                '//noscript[normalize-space(.)="Please enable JavaScript on your browser."]'
            ))
            ids = shopee_ids(url)
            logger.info(
                "shopee listing status=%d hop=%d bytes=%d ids=%d scripts=%d state=%d og=%d jsonld=%d "
                "js_prompt=%d item_marker=%d",
                response.status_code, hop, len(response.content), bool(ids), len(page.css("script")),
                bool(page.css(SHOPEE_STATE)), bool(page.css('meta[property="og:url"]')),
                bool(page.css('script[type="application/ld+json"]')), requires_js,
                bool(ids and ids[1].encode("ascii") in response.content),
            )
            # Some share links lead to a JavaScript landing page. Only use the
            # numeric seller/item pair, never a destination in the query string.
            if (landing and host == "shopee.co.id" and requires_js and not page.css(SHOPEE_STATE)
                    and not page.css('meta[property="og:url"], script[type="application/ld+json"]')):
                landing_ids = landing.groups()
                url = f"https://shopee.co.id/product/{landing_ids[0]}/{landing_ids[1]}"
                continue
        elif marketplace == "tokopedia":
            logger.info("tokopedia listing status=%d redirects=%d bytes=%d shell=%d",
                        response.status_code, hop, len(response.content), needs_rendering(page))
        return url, page
    raise UpstreamError("The marketplace link exceeded the redirect limit.", "redirect_limit")


async def browser_product_page(url: str, proxy: str) -> Selector:
    started = monotonic()
    async with AsyncStealthySession(
        headless=True,
        network_idle=False,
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
        logger.info("tokopedia browser startup_ms=%d", (monotonic() - started) * 1000)
        page = await browser.fetch(url, wait_selector=TOKOPEDIA_READY)
    logger.info("tokopedia browser status=%d elapsed_ms=%d", page.status, (monotonic() - started) * 1000)
    if not 200 <= page.status < 300:
        raise UpstreamError(f"Tokopedia returned HTTP {page.status}.", f"http_{page.status}")
    product_url(page.url, "tokopedia")
    check_access(page, page.url)
    return page


def tokopedia_outage(page: Selector) -> bool:
    return any(text.strip() == TOKOPEDIA_OUTAGE for text in page.css("#zeus-root ::text").getall())


def browser_fits() -> bool:
    """Leave Chromium out of small cgroups even when the host has abundant RAM."""
    if os.getenv("TOKOPEDIA_HTTP_ONLY") == "1":
        return False
    for directory, limit_file, current_file in (
        ("/sys/fs/cgroup", "memory.max", "memory.current"),
        ("/sys/fs/cgroup/memory", "memory.limit_in_bytes", "memory.usage_in_bytes"),
    ):
        try:
            limit = int((Path(directory) / limit_file).read_text())
        except (OSError, ValueError):
            continue  # Non-Linux, missing controller, or an unlimited cgroup.
        try:
            used = int((Path(directory) / current_file).read_text())
        except (OSError, ValueError):
            return False
        # The browser alone can consume the remaining space in a 512 MiB worker.
        return limit - used > 512 * 1024 * 1024
    # Render may hide the enclosing host's quota from the container.
    return os.getenv("RENDER") != "true"


def needs_rendering(page: Selector | None) -> bool:
    if page is None or tokopedia_outage(page):
        return True
    if not page.css("#zeus-root"):
        return False
    if not page.css("h1"):
        return True
    if page.css(f"{TOKOPEDIA_PRICE}, {TOKOPEDIA_DESCRIPTION}"):
        return False
    return not (page.css('meta[property="og:type"][content="product"]') and public_idr_price(page, "price"))


async def tokopedia_listing(url: str, page: Selector | None) -> tuple[str, Product]:
    if not needs_rendering(page):
        return url, tokopedia_product(page)
    if not browser_fits():
        # A transient shell can be followed by fully rendered HTML. Reload only
        # the validated final URL, with one total deadline across all attempts.
        received_html = page is not None
        for attempt, delay in enumerate((3, 12), start=1):
            await asyncio.sleep(delay)
            url, page = await http_product_page(url, "tokopedia", final_attempt=attempt == 2)
            if not needs_rendering(page):
                return url, tokopedia_product(page)
            if attempt == 1 and page is not None:
                received_html = True
        # Two transport failures followed by the first actual shell leave no
        # chance for the usual shell recovery. Allow one reload in that case.
        if not received_html and not tokopedia_outage(page):
            logger.info("tokopedia listing retry=first_shell_after_transport")
            await asyncio.sleep(3)
            url, page = await http_product_page(url, "tokopedia", final_attempt=True)
            if not needs_rendering(page):
                return url, tokopedia_product(page)
        reason = "marketplace_outage" if tokopedia_outage(page) else "unrendered_listing"
        raise UpstreamError("Tokopedia is temporarily unavailable.", reason)

    reason = "marketplace_outage"
    if page is None or not tokopedia_outage(page):
        try:
            async with browser_proxy() as proxy:
                page = await browser_product_page(url, proxy)
        except TargetClosedError:
            reason = "browser_closed"
        else:
            url = product_url(page.url, "tokopedia")[0]
            if not tokopedia_outage(page):
                return url, tokopedia_product(page)

    # A closed browser or Tokopedia's explicit reload prompt gets one pinned
    # HTTP attempt within the original deadline. Never start a second browser.
    logger.info("tokopedia retrying listing once reason=%s", reason)
    await asyncio.sleep(1)
    url, page = await http_product_page(url, "tokopedia")
    if page is None or tokopedia_outage(page) or not page.css("h1"):
        raise UpstreamError("Tokopedia is temporarily unavailable.", reason)
    return url, tokopedia_product(page)


async def scrape(url: str, marketplace: str) -> tuple[str, Product]:
    async with asyncio.timeout(60 if marketplace == "tokopedia" else 18):
        url, page = await http_product_page(url, marketplace)
        if marketplace == "tokopedia":
            return await tokopedia_listing(url, page)
        extractor = tiktok_product if marketplace == "tiktok" else shopee_product
        return url, extractor(page)
