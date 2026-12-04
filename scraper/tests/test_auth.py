import os
import unittest
from secrets import token_urlsafe
from unittest.mock import patch

from httpx import ASGITransport, AsyncClient

from main import app
from products import Product


class ScraperAuthTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.url = "https://www.tokopedia.com/example"
        self.key = token_urlsafe(32)
        self.enterContext(patch.dict(os.environ, {"SCRAPER_API_KEY": self.key}))
        self.scrape = self.enterContext(
            patch("main.scrape", return_value=(self.url, Product(name="Product")))
        )
        self.client = await self.enterAsyncContext(
            AsyncClient(transport=ASGITransport(app=app), base_url="http://scraper.test")
        )

    async def test_valid_key_reaches_scraper(self):
        result = await self.client.post("/scrape", json={"url": self.url}, headers={"X-API-Key": self.key})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["product"]["name"], "Product")
        self.assertNotIn(self.key, result.text)
        self.scrape.assert_awaited_once_with(self.url, "tokopedia")

    async def test_missing_and_invalid_keys_are_rejected(self):
        invalid_key = token_urlsafe(32)
        for headers in ({}, {"X-API-Key": invalid_key}):
            with self.subTest(has_key=bool(headers)):
                result = await self.client.post("/scrape", json={"url": self.url}, headers=headers)
                self.assertEqual(result.status_code, 401)
                self.assertEqual(result.json()["error"]["code"], "unauthorized")
                self.assertNotIn(invalid_key, result.text)
                self.assertNotIn(self.key, result.text)
        self.scrape.assert_not_awaited()

    async def test_unset_and_blank_configuration_fail_closed(self):
        for configured in (None, "", "  "):
            with self.subTest(configured=configured):
                if configured is None:
                    os.environ.pop("SCRAPER_API_KEY", None)
                else:
                    os.environ["SCRAPER_API_KEY"] = configured
                result = await self.client.post(
                    "/scrape", json={"url": self.url}, headers={"X-API-Key": self.key}
                )
                self.assertEqual(result.status_code, 503)
                self.assertEqual(result.json()["error"]["code"], "scraper_unavailable")
        self.scrape.assert_not_awaited()

    async def test_health_is_public_even_without_configuration(self):
        for configured in (True, False):
            with self.subTest(configured=configured):
                if not configured:
                    os.environ.pop("SCRAPER_API_KEY", None)
                result = await self.client.get("/health")
                self.assertEqual(result.status_code, 200)
                self.assertEqual(result.json(), {"status": "ok"})
