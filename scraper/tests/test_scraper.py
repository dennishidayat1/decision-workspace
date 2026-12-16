import asyncio
import json
import os
import socket
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from urllib.parse import urlsplit

from curl_cffi import CurlECode
from curl_cffi.requests.exceptions import RequestException
from fastapi import Response
from patchright._impl._errors import TargetClosedError
from scrapling import Selector

from main import ScrapeRequest, scrape_product
from outbound import UnsafeDestination, browser_proxy, product_url, public_addresses
from products import (
    MarketplaceDnsTimeout,
    Product,
    UpstreamError,
    browser_fits,
    http_product_page,
    needs_rendering,
    scrape,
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

    def test_shopee_public_card_requires_matching_listing_and_image(self):
        url = "https://shopee.co.id/product/123/42"
        html = (
            '<meta property="og:title" content="Jual Jeans | Blue | Shopee Indonesia">'
            '<meta property="og:url" content="https://shopee.co.id/Jeans-i.123.42">'
            '<meta property="og:image" content="https://down-id.img.susercontent.com/file/id-abc">'
            '<meta property="og:description" content="Beli sekarang, gratis ongkir">'
        )
        self.assertEqual(shopee_product(Selector(html, url=url)), Product(
            name="Jeans | Blue", image="https://down-id.img.susercontent.com/file/id-abc",
        ))
        for invalid in (html.replace("123.42", "987.42"), html.replace("123.42", "123.99"),
                        html.replace("Jual ", ""), html.replace("down-id.img.susercontent.com", "127.0.0.1"),
                        html + '<script data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ==">{</script>'):
            with self.assertRaises(UpstreamError):
                shopee_product(Selector(invalid, url=url))

    def test_shopee_title_and_gallery_recover_partial_item(self):
        item = {"title": "Blue denim", "shop_id": 123, "images": ["first", "second"]}
        payload = {"initialState": {"DOMAIN_CONTEXT": {"data": {"itemId": 42}},
                                    "item": {"items": {"42": item}}}}
        html = f'<script data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ==">{json.dumps(payload)}</script>'
        self.assertEqual(shopee_product(Selector(html, url="https://shopee.co.id/product/123/42")),
                         Product(name="Blue denim", image="https://down-id.img.susercontent.com/file/first"))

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

    def test_shopee_accepts_explicit_idr_prices_without_guessing_units(self):
        payload = {"initialState": {"DOMAIN_CONTEXT": {"data": {"itemId": 42}},
                                    "item": {"items": {"42": {"name": "Jeans"}}}}}
        markup = (
            '<script data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ==">'
            f'{json.dumps(payload)}</script>'
            '<meta property="product:price:amount" content="120000.00">'
            '<meta property="product:price:currency" content="IDR">'
            '<meta property="product:sale_price:amount" content="90000">'
            '<meta property="product:sale_price:currency" content="IDR">'
        )
        self.assertEqual(shopee_product(Selector(markup)), Product(
            name="Jeans", price="Rp90000", original_price="Rp120000",
        ))
        for invalid in (markup.replace("IDR", "USD"), markup.replace("120000.00", "1.200").replace("90000", "-1")):
            self.assertEqual(shopee_product(Selector(invalid)), Product(name="Jeans"))

    def test_shopee_rejects_embedded_state_for_a_different_seller(self):
        payload = {"initialState": {"DOMAIN_CONTEXT": {"data": {"itemId": 42}},
                                    "item": {"items": {"42": {"name": "Jeans", "shop_id": 123}}}}}
        html = f'<script data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ==">{json.dumps(payload)}</script>'
        with self.assertRaises(UpstreamError):
            shopee_product(Selector(html, url="https://shopee.co.id/product/999/42"))
        self.assertEqual(shopee_product(Selector(html, url="https://shopee.co.id/Jeans-i.123.42")).name, "Jeans")

    def test_tiktok_security_check_is_not_a_product(self):
        page = Selector("<title>Security Check</title><h1>Verify</h1>")
        with self.assertRaises(UpstreamError) as failure:
            tiktok_product(page)
        self.assertEqual(failure.exception.reason, "security_check")

    def test_shopee_schema_requires_the_requested_seller_and_item(self):
        url = "https://shopee.co.id/Jeans-i.123.456"
        offer = {
            "@type": "Offer", "priceCurrency": "IDR", "price": "90000",
            "priceSpecification": {
                "priceType": "https://schema.org/StrikethroughPrice",
                "priceCurrency": "IDR", "price": 120000,
            },
        }
        product = {
            "@type": "Product", "url": "https://shopee.co.id/product/123/456",
            "name": "Jeans", "image": ["https://down-id.img.susercontent.com/file/id-abc"],
            "description": "Blue denim", "offers": offer,
        }

        def page(data):
            return Selector(f'<script type="application/ld+json">{json.dumps(data)}</script>', url=url)

        recommendation = {**product, "name": "Other seller", "url": "https://shopee.co.id/product/999/456"}
        self.assertEqual(shopee_product(page({"@graph": [recommendation, product]})), Product(
            name="Jeans", price="Rp90000", original_price="Rp120000",
            image=product["image"][0], description="Blue denim",
        ))
        with self.assertRaises(UpstreamError):
            shopee_product(page(recommendation))
        for excluded in (
            {**offer, "validForMemberTier": "VIP"},
            {**offer, "url": recommendation["url"]},
            {**offer, "priceCurrency": "USD"},
            [offer, offer],
        ):
            result = shopee_product(page({**product, "offers": excluded, "image": "https://127.0.0.1/file/x"}))
            self.assertIsNone(result.price)
            self.assertIsNone(result.original_price)
            self.assertIsNone(result.image)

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

    def test_tokopedia_product_metadata_and_nested_heading(self):
        page = Selector(
            '<div id="zeus-root"><h1>Jeans <span>Blue</span></h1></div><meta property="og:type" content="product">'
            '<meta property="product:price:currency" content="Rp">'
            '<meta property="product:price:amount" content="189900">'
        )
        self.assertEqual(tokopedia_product(page), Product(name="Jeans Blue", price="Rp189900"))
        self.assertFalse(needs_rendering(page))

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


class MemoryTests(unittest.TestCase):
    @patch.dict(os.environ, {"TOKOPEDIA_HTTP_ONLY": "0", "RENDER": ""})
    def test_cgroup_headroom(self):
        for limit, used, allowed in [(512, 0, False), (768, 260, False), (768, 52, True)]:
            values = [str(limit * 2**20), str(used * 2**20)]
            for prefix in ([], [FileNotFoundError]):
                with patch("products.Path.read_text", side_effect=prefix + values):
                    self.assertEqual(browser_fits(), allowed)

    def test_hidden_limit_and_explicit_http_only(self):
        with patch("products.Path.read_text", side_effect=FileNotFoundError):
            with patch.dict(os.environ, {"TOKOPEDIA_HTTP_ONLY": "0", "RENDER": "true"}):
                self.assertFalse(browser_fits())
            with patch.dict(os.environ, {"TOKOPEDIA_HTTP_ONLY": "1", "RENDER": ""}):
                self.assertFalse(browser_fits())
            with patch.dict(os.environ, {"TOKOPEDIA_HTTP_ONLY": "0", "RENDER": ""}):
                self.assertTrue(browser_fits())


class OutboundTests(unittest.IsolatedAsyncioTestCase):
    listing = "https://www.tokopedia.com/shop/product"
    product_html = (
        '<div id="zeus-root"><h1>Jeans</h1>'
        '<div data-testid="lblPDPDetailProductPrice"><span>Rp100.000</span></div></div>'
    )

    async def test_shopee_share_landing_uses_only_the_validated_numeric_path(self):
        landing = "https://shopee.co.id/opaanlp/123/42?redirect=https://127.0.0.1/"
        prompt = b"<noscript>Please enable JavaScript on your browser.</noscript>"
        direct = "https://shopee.co.id/product/123/42"
        payload = {"initialState": {"DOMAIN_CONTEXT": {"data": {"itemId": 42}},
                                    "item": {"items": {"42": {"name": "Jeans", "shop_id": 123}}}}}
        html = f'<script data-module="cGNtYWxsLXByb2R1Y3RkZXRhaWxzcGFnZQ==">{json.dumps(payload)}</script>'
        get = AsyncMock(side_effect=[
            SimpleNamespace(status_code=301, headers={"location": landing}),
            SimpleNamespace(status_code=200, content=prompt, encoding="utf-8"),
            SimpleNamespace(status_code=200, content=html.encode(), encoding="utf-8"),
        ])
        with patch("products.public_addresses", return_value=["8.8.8.8"]) as dns, \
                patch("products.AsyncSession") as session:
            session.return_value.__aenter__.return_value.get = get
            result = await scrape("https://s.shopee.co.id/test", "shopee")
        self.assertEqual(result, (direct, Product(name="Jeans")))
        self.assertEqual(get.await_args.args[0], direct)
        self.assertEqual(dns.await_count, 3)

    async def test_shopee_landing_stops_at_denial_or_different_listing(self):
        landing = "https://shopee.co.id/opaanlp/123/42"
        prompt = b"<noscript>Please enable JavaScript on your browser.</noscript>"
        for url, body, count in [
            (landing, b"<title>Security Check</title>" + prompt, 1),
            (landing, b'<input type="password">' + prompt, 1),
            (landing + "/extra", prompt, 1),
            (landing, b"<h1>Unknown page</h1>", 1),
            (landing, prompt, 2),
        ]:
            get = AsyncMock(side_effect=[
                SimpleNamespace(status_code=200, content=body, encoding="utf-8"),
                SimpleNamespace(status_code=302, headers={"location": "/product/999/42"}),
            ])
            with patch("products.public_addresses", return_value=["8.8.8.8"]), \
                    patch("products.AsyncSession") as session:
                session.return_value.__aenter__.return_value.get = get
                with self.assertRaises(UpstreamError):
                    await scrape(url, "shopee")
                self.assertEqual(get.await_count, count)

    async def test_shopee_diagnostics_exclude_urls_and_page_content(self):
        response = SimpleNamespace(status_code=200, encoding="utf-8", content=b"<script>privateBody</script>")
        with patch("products.public_addresses", return_value=["8.8.8.8"]), \
                patch("products.AsyncSession") as session, self.assertLogs("uvicorn.error", "INFO") as logs:
            session.return_value.__aenter__.return_value.get = AsyncMock(return_value=response)
            await http_product_page("https://shopee.co.id/product/123/42?secretValue", "shopee")
        self.assertIn("ids=1 scripts=1 state=0 og=0 jsonld=0", logs.output[0])
        for private in ("secretValue", "privateBody", "/product/"):
            self.assertNotIn(private, logs.output[0])

    async def test_tokopedia_short_link_uses_server_rendered_html_without_browser(self):
        get = AsyncMock(side_effect=[
            SimpleNamespace(status_code=302, headers={"location": self.listing}),
            SimpleNamespace(status_code=200, content=self.product_html.encode(), encoding="utf-8"),
        ])
        with patch("products.public_addresses", return_value=["8.8.8.8"]), patch("products.AsyncSession") as session, \
                patch("products.browser_product_page") as browser:
            session.return_value.__aenter__.return_value.get = get
            result = await scrape("https://tk.tokopedia.com/example", "tokopedia")
        self.assertEqual(result, (self.listing, Product(name="Jeans", price="Rp100.000")))
        self.assertEqual(get.await_count, 2)
        browser.assert_not_called()

    async def test_small_worker_reloads_resolved_listing_with_fresh_dns(self):
        get = AsyncMock(side_effect=[
            SimpleNamespace(status_code=302, headers={"location": self.listing}),
            SimpleNamespace(status_code=200, content=b'<div id="zeus-root"></div>', encoding="utf-8"),
            SimpleNamespace(status_code=200, content=self.product_html.encode(), encoding="utf-8"),
        ])
        with patch("products.Path.read_text", side_effect=[str(512 * 2**20), "0"]), \
                patch("products.public_addresses", return_value=["8.8.8.8"]) as dns, \
                patch("products.AsyncSession") as session, patch("products.browser_proxy") as proxy, \
                patch("products.asyncio.sleep", new_callable=AsyncMock):
            session.return_value.__aenter__.return_value.get = get
            url, product = await scrape("https://tk.tokopedia.com/example", "tokopedia")
            self.assertEqual((url, product.name), (self.listing, "Jeans"))
            self.assertEqual(dns.await_count, 3)
            self.assertEqual(get.await_args.args[0], self.listing)
            proxy.assert_not_called()

    @patch.dict(os.environ, {"TOKOPEDIA_HTTP_ONLY": "1"})
    async def test_first_shell_after_two_transport_failures_has_one_reload(self):
        timeout = RequestException("timeout", code=CurlECode.OPERATION_TIMEDOUT)
        shell = SimpleNamespace(status_code=200, content=b'<div id="zeus-root"></div>', encoding="utf-8")
        good = SimpleNamespace(status_code=200, content=self.product_html.encode(), encoding="utf-8")
        denied = SimpleNamespace(status_code=403)
        for responses, success in [
            ([timeout, timeout, shell, good], True),
            ([timeout, timeout, shell, shell], False),
            ([timeout, timeout, denied], False),
            ([timeout, shell, shell], False),
            ([shell, timeout, shell], False),
        ]:
            get = AsyncMock(side_effect=responses)
            with patch("products.public_addresses", return_value=["8.8.8.8"]) as dns, \
                    patch("products.AsyncSession") as session, patch("products.browser_proxy") as proxy, \
                    patch("products.asyncio.sleep", new_callable=AsyncMock):
                session.return_value.__aenter__.return_value.get = get
                if success:
                    _, product = await scrape(self.listing, "tokopedia")
                    self.assertEqual(product.name, "Jeans")
                else:
                    with self.assertRaises(UpstreamError):
                        await scrape(self.listing, "tokopedia")
                self.assertEqual(dns.await_count, len(responses))
                proxy.assert_not_called()

    @patch.dict(os.environ, {"TOKOPEDIA_HTTP_ONLY": "1"})
    async def test_constrained_retries_stop_at_denial_or_budget(self):
        shell = SimpleNamespace(status_code=200, content=b'<div id="zeus-root"></div>', encoding="utf-8")
        for last, reason, attempts in [
            (SimpleNamespace(status_code=429), "http_429", 2),
            (shell, "unrendered_listing", 3),
            (RequestException("reset", code=CurlECode.HTTP2_STREAM), "stream_reset", 3),
            (RequestException("timeout", code=CurlECode.OPERATION_TIMEDOUT), None, 3),
        ]:
            get = AsyncMock(side_effect=[shell, last, last])
            with patch("products.public_addresses", return_value=["8.8.8.8"]), \
                    patch("products.AsyncSession") as session, patch("products.browser_proxy") as proxy, \
                    patch("products.asyncio.sleep", new_callable=AsyncMock):
                session.return_value.__aenter__.return_value.get = get
                with self.assertRaises(UpstreamError if reason else TimeoutError) as error:
                    await scrape(self.listing, "tokopedia")
                if reason:
                    self.assertEqual(error.exception.reason, reason)
                self.assertEqual(get.await_count, attempts)
                proxy.assert_not_called()

    @patch("products.browser_fits", return_value=True)
    async def test_tokopedia_renders_shell_and_retries_explicit_outage_only_once(self, _fits):
        shell = Selector('<div id="zeus-root"></div>')
        outage = Selector('<div id="zeus-root"><h2>Ada gangguan di rumah Toped</h2></div>', url=self.listing)
        for retry in (outage, Selector(self.product_html)):
            with patch("products.http_product_page", side_effect=[(self.listing, shell), (self.listing, retry)]) as get, \
                    patch("products.browser_product_page", return_value=outage) as browser, \
                    patch("products.asyncio.sleep", new_callable=AsyncMock):
                if retry is outage:
                    with self.assertRaises(UpstreamError) as error:
                        await scrape(self.listing, "tokopedia")
                    self.assertEqual(error.exception.reason, "marketplace_outage")
                else:
                    _, product = await scrape(self.listing, "tokopedia")
                    self.assertEqual(product.price, "Rp100.000")
                self.assertEqual(get.await_count, 2)
                browser.assert_awaited_once()

    async def test_access_restrictions_never_start_browser_or_retry(self):
        for status, html in [(403, ""), (429, ""), (200, "<title>Security Check</title>"),
                             (200, '<div id="zeus-root"><input type="password"></div>')]:
            result = SimpleNamespace(status_code=status, content=html.encode(), encoding="utf-8")
            get = AsyncMock(return_value=result)
            with patch("products.public_addresses", return_value=["8.8.8.8"]), patch("products.AsyncSession") as session, \
                    patch("products.browser_product_page") as browser:
                session.return_value.__aenter__.return_value.get = get
                with self.assertRaises(UpstreamError):
                    await scrape(self.listing, "tokopedia")
                get.assert_awaited_once()
                browser.assert_not_called()

    @patch("products.browser_fits", return_value=True)
    async def test_closed_browser_can_recover_once_with_http(self, _fits):
        responses = [(self.listing, None), (self.listing, Selector(self.product_html))]
        with patch("products.http_product_page", side_effect=responses) as get, \
                patch("products.browser_product_page", side_effect=TargetClosedError()) as browser, \
                patch("products.asyncio.sleep", new_callable=AsyncMock):
            _, product = await scrape(self.listing, "tokopedia")
        self.assertEqual(product.name, "Jeans")
        self.assertEqual(get.await_count, 2)
        browser.assert_awaited_once()

    async def test_timeout_after_denied_headers_does_not_fall_back(self):
        error = RequestException("timeout", code=CurlECode.OPERATION_TIMEDOUT,
                                 response=SimpleNamespace(status_code=403))
        with patch("products.public_addresses", return_value=["8.8.8.8"]), patch("products.AsyncSession") as session, \
                patch("products.browser_product_page") as browser:
            session.return_value.__aenter__.return_value.get = AsyncMock(side_effect=error)
            with self.assertRaises(UpstreamError) as failure:
                await scrape(self.listing, "tokopedia")
            self.assertEqual(failure.exception.reason, "http_403")
            browser.assert_not_called()

    async def test_stream_reset_fallback_is_limited_to_tokopedia_listings(self):
        get = AsyncMock(side_effect=RequestException("reset", code=CurlECode.HTTP2_STREAM))
        with patch("products.public_addresses", return_value=["8.8.8.8"]), patch("products.AsyncSession") as session:
            session.return_value.__aenter__.return_value.get = get
            self.assertEqual(await http_product_page(self.listing, "tokopedia"), (self.listing, None))
            with self.assertRaises(RequestException):
                await http_product_page("https://tk.tokopedia.com/example", "tokopedia")
            with self.assertRaises(RequestException):
                await http_product_page("https://shp.ee/test", "shopee")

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
