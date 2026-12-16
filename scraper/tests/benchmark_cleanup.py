"""Exercise real Chromium cancellation and recovery with Docker networking disabled."""

import asyncio
from unittest.mock import patch

from scrapling import Selector

import products
from benchmark_live import benchmark


async def shell(url, marketplace):
    return "https://www.tokopedia.com/shop/item", Selector('<div id="zeus-root"></div>')


async def check_cleanup():
    original = products.AsyncStealthySession.fetch
    attempts = 0

    async def fixture(session, url, *, page_setup, **kwargs):
        nonlocal attempts
        attempts += 1

        async def respond(route):
            if route.request.resource_type == "document":
                await route.fulfill(
                    status=200, content_type="text/html",
                    body='<h1>Fixture</h1><div data-testid="lblPDPDetailProductPrice">Rp100.000</div>',
                )
            else:
                await route.abort()

        async def setup(page):
            await page_setup(page)
            await page.route("**/*", respond)

        if attempts == 1:
            kwargs["wait_selector"] = "#intentionally-absent"
            async with asyncio.timeout(4):
                return await original(session, url, page_setup=setup, **kwargs)
        return await original(session, url, page_setup=setup, **kwargs)

    with patch.object(products, "http_product_page", shell), \
            patch.object(products.AsyncStealthySession, "fetch", fixture):
        reports = await benchmark(["cartiera", "trondheim"])
    assert attempts == 2 and [r["status"] for r in reports] == [504, 200]
    assert reports[1]["fields"] == ["name", "price"]
    assert all(not r["remaining_processes"] and not r["oom_kills"] for r in reports)


if __name__ == "__main__":
    asyncio.run(check_cleanup())
