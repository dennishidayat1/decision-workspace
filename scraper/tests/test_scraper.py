import asyncio
import json
import socket
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from urllib.parse import urlsplit

from fastapi import Response
from scrapling import Selector

from main import ScrapeRequest, scrape_product
from outbound import UnsafeDestination, browser_proxy, product_url, public_addresses
from products import (
    MarketplaceDnsTimeout,
    Product,
    UpstreamError,
    http_product_page,
    shopee_product,
    tiktok_product,
    tokopedia_product,
)


class ProductTests(unittest.TestCase):
    def test_tiktok_product(self):
        item = {
            "title": "Jeans",
            "price": {"real_price": "Rp100.000", "original_price": "Rp120.000"},
            "images": [{"url_list": ["https://cdn.example/image.jpg"]}],
            "desc_blocks": [{"type": "text", "text": "Denim"}, {"type": "ul", "content": ["Blue"]}],
        }
        payload = {"loaderData": {"product": {"page_config": {"components_map": [
            {"component_data": {"product_info": item}},
        ]}}}}
        page = Selector(f'<script id="__MODERN_ROUTER_DATA__">{json.dumps(payload)}</script>')
        self.assertEqual(tiktok_product(page), Product(
            name="Jeans", price="Rp100.000", original_price="Rp120.000",
            image="https://cdn.example/image.jpg", description="Denim\n- Blue",
        ))

    def test_shopee_ignores_price_fields(self):
        item = {"name": "Jeans", "price": 10, "price_before_discount": 20,
                "image": "abc", "description": "Denim"}
        payload = {"initialState": {"DOMAIN_CONTEXT": {"data": {"itemId": 42}},
                                    "item": {"items": {"42": item}}}}
        page = Selector(
            '<script data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ==">'
            f'{json.dumps(payload)}</script>'
        )
        self.assertEqual(shopee_product(page), Product(
            name="Jeans", image="https://down-id.img.susercontent.com/file/abc", description="Denim",
        ))

    def test_tiktok_security_check_is_not_a_product(self):
        page = Selector("<title>Security Check</title><h1>Verify</h1>")
        with self.assertRaises(UpstreamError) as failure:
            tiktok_product(page)
        self.assertEqual(failure.exception.reason, "security_check")

    def test_shopee_distinguishes_missing_state_from_invalid_state(self):
        pages = (
            ("<h1>Sign in</h1>", "missing_product_state"),
            ('<script data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ==">{</script>', "invalid_product_state"),
        )
        for html, reason in pages:
            with self.subTest(reason=reason), self.assertRaises(UpstreamError) as failure:
                shopee_product(Selector(html))
            self.assertEqual(failure.exception.reason, reason)

    def test_tokopedia_product(self):
        page = Selector(
            '<meta property="og:image" content="https://cdn.example/image.jpg"><h1>Jeans</h1>'
            '<span data-testid="lblPDPDetailProductPrice">Rp100.000</span>'
            '<span data-testid="lblPDPDetailOriginalPrice">Rp120.000</span>'
            '<div data-testid="lblPDPDescriptionProduk"><p>Denim</p><p>Blue</p></div>'
        )
        self.assertEqual(tokopedia_product(page), Product(
            name="Jeans", price="Rp100.000", original_price="Rp120.000",
            image="https://cdn.example/image.jpg", description="Denim\nBlue",
        ))

    def test_tokopedia_requires_listing_details_beyond_generic_header(self):
        page = Selector('<title>Tokopedia</title><h1>Sign in</h1>')
        with self.assertRaises(UpstreamError):
            tokopedia_product(page)

    def test_tokopedia_accepts_description_without_price(self):
        page = Selector(
            '<h1>Jeans</h1><div data-testid="lblPDPDescriptionProduk"><p>Denim</p></div>'
        )
        self.assertEqual(tokopedia_product(page), Product(name="Jeans", description="Denim"))

    def test_short_link_detection(self):
        for url, expected in (
            ("https://vt.tiktok.com/example", "tiktok"),
            ("https://vt.tokopedia.com/t/example", "tiktok"),
            ("https://tk.tokopedia.com/example", "tokopedia"),
            ("https://s.shopee.co.id/example", "shopee"),
            ("https://shp.ee/example", "shopee"),
        ):
            with self.subTest(url=url):
                self.assertEqual(product_url(url)[1], expected)

    def test_reject_unsafe_url(self):
        for url in (
            "http://www.tokopedia.com/a", "https://127.0.0.1/a", "https://[::1]/a",
            "https://www.tokopedia.com.example.org/a", "https://user@www.tokopedia.com/a",
            "https://www.tokopedia.com:8443/a", "https://www.tokopedia.com\\@evil.test/a",
            "https://www.tokopedia.com/a\nb",
        ):
            with self.subTest(url=url), self.assertRaises(UnsafeDestination):
                product_url(url)


class OutboundTests(unittest.IsolatedAsyncioTestCase):
    async def test_http_dns_timeout_does_not_start_transport(self):
        with patch("products.public_addresses", side_effect=TimeoutError), patch("products.AsyncSession") as session:
            with self.assertRaises(MarketplaceDnsTimeout):
                await http_product_page("https://shopee.co.id/example", "shopee")
        session.assert_not_called()

    async def test_mixed_dns_answer_is_rejected(self):
        records = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, 443))
                   for ip in ("8.8.8.8", "169.254.169.254")]
        with patch.object(asyncio.get_running_loop(), "getaddrinfo", return_value=records):
            with self.assertRaises(UnsafeDestination):
                await public_addresses("www.tokopedia.com")

    async def test_http_redirect_validated_before_second_request(self):
        for location in ("https://127.0.0.1/admin", "https://www.tokopedia.com/product"):
            with self.subTest(location=location):
                get = AsyncMock(return_value=SimpleNamespace(status_code=302, headers={"location": location}))
                with patch("products.public_addresses", return_value=["8.8.8.8"]), patch("products.AsyncSession") as session:
                    session.return_value.__aenter__.return_value.get = get
                    with self.assertRaises(UnsafeDestination):
                        await http_product_page("https://shp.ee/example", "shopee")
                get.assert_awaited_once_with("https://shp.ee/example", allow_redirects=False)

    async def test_browser_proxy_blocks_disallowed_destination(self):
        async with browser_proxy() as proxy:
            address = urlsplit(proxy)
            reader, writer = await asyncio.open_connection(address.hostname, address.port)
            try:
                writer.write(b"CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n")
                await writer.drain()
                self.assertIn(b"403 Forbidden", await reader.readline())
            finally:
                writer.close()
                await writer.wait_closed()

    async def test_busy_request_does_not_launch_second_scrape(self):
        started = asyncio.Event()
        finish = asyncio.Event()

        async def slow_scrape(url, _marketplace):
            started.set()
            await finish.wait()
            return url, Product(name="Product")

        request = ScrapeRequest(url="https://www.tokopedia.com/example")
        with patch("main.scrape", side_effect=slow_scrape) as mocked:
            first = asyncio.create_task(scrape_product(request, Response()))
            try:
                await asyncio.wait_for(started.wait(), timeout=1)
                response = Response()
                result = await scrape_product(request, response)
                self.assertEqual(response.status_code, 429)
                self.assertEqual(result.error.code, "busy")
                mocked.assert_awaited_once()
            finally:
                finish.set()
                await first
