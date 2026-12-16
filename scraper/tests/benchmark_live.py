"""Profile one or more authenticated requests in a resource-limited Linux container."""

import asyncio
import json
import os
from pathlib import Path
import secrets
import sys
from time import monotonic
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import uvicorn

import products
from main import app


LISTINGS = {
    "trondheim": "https://tk.tokopedia.com/ZSpuKfdyw/",
    "trondheim-direct": (
        "https://www.tokopedia.com/trondheim-original/"
        "trondheim-celana-denim-pria-loose-jeans-luz-bioblitz-1731457026907866405"
    ),
    "cartiera": (
        "https://www.tokopedia.com/cartiera/cartiera-nava-ankle-pants-pria-celana-panjang-"
        "formal-slim-fit-flexy-waist-1732311224658331085-1736089788274017741"
    ),
    "elaris": (
        "https://shopee.co.id/Elaris-Jeans-Flared-Jeans-Regular-Celana-Jeans-Cutbray-"
        "Wanita-Highwaist-i.1495469161.41968647632"
    ),
    "elaris-id": "https://shopee.co.id/product/1495469161/41968647632",
    "hamata": "https://vt.tokopedia.com/t/ZS95r8m1tNwjj-630tx/",
    "hamata-direct": "https://shop-id.tokopedia.com/pdp/1738130900974340055",
}
CGROUP = Path("/sys/fs/cgroup")


def counter(filename, name):
    values = dict(line.split() for line in (CGROUP / filename).read_text().splitlines())
    return int(values[name])


def request_product(url):
    request = Request(
        "http://127.0.0.1:8000/scrape",
        data=json.dumps({"url": url}).encode(),
        headers={"Content-Type": "application/json", "X-API-Key": os.environ["SCRAPER_API_KEY"]},
    )
    try:
        response = build_opener(ProxyHandler({})).open(request, timeout=100)
    except HTTPError as error:
        response = error
    with response:
        return response.status, json.load(response)


def memory():
    return round(int((CGROUP / "memory.current").read_text()) / 2**20, 1)


def remaining_processes():
    # The benchmark has its own PID namespace. Count even zombies and the
    # Patchright driver, whose Linux process name may just be MainThread.
    names = []
    for path in Path("/proc").glob("[0-9]*/comm"):
        if int(path.parent.name) in (1, os.getpid()):
            continue
        try:
            name = path.read_text().strip()
            state = (path.parent / "stat").read_text().rsplit(")", 1)[1].split()[0]
            names.append(f"{name}:{state}")
        except FileNotFoundError:
            continue
    return names


async def profile(label):
    stages = {}
    start = monotonic()
    cpu = counter("cpu.stat", "usage_usec")
    kills = counter("memory.events", "oom_kill")
    stage = "initial"
    attempts = 0

    def sample():
        current = memory()
        stages[stage] = max(stages.get(stage, 0), current)

    def mark(name):
        nonlocal stage
        sample()
        stage = name
        sample()

    async def monitor():
        while True:
            sample()
            await asyncio.sleep(0.1)

    original_browser = products.browser_product_page
    original_fetch = products.AsyncStealthySession.fetch
    original_http = products.http_product_page

    async def http(*args, **kwargs):
        nonlocal attempts
        attempts += 1
        mark(f"http_{attempts}")
        try:
            return await original_http(*args, **kwargs)
        finally:
            mark("parse_or_backoff")

    async def browser(*args, **kwargs):
        mark("startup")
        try:
            return await original_browser(*args, **kwargs)
        finally:
            mark("after_browser")

    async def fetch(session, *args, **kwargs):
        mark("new_page")

        async def setup(page):
            mark("navigation")
            page.on("domcontentloaded", lambda: mark("render"))

        try:
            return await original_fetch(session, *args, page_setup=setup, **kwargs)
        finally:
            mark("shutdown")

    idle = memory()
    sampler = asyncio.create_task(monitor())
    try:
        with patch.object(products, "http_product_page", http), \
                patch.object(products, "browser_product_page", browser), \
                patch.object(products.AsyncStealthySession, "fetch", fetch):
            status, result = await asyncio.to_thread(request_product, LISTINGS[label])
        sample()
    finally:
        sampler.cancel()
        await asyncio.gather(sampler, return_exceptions=True)
    elapsed = monotonic() - start
    cpu_used = counter("cpu.stat", "usage_usec") - cpu
    end = memory()
    await asyncio.sleep(2)
    product = result.get("product") or {}
    report = {
        "listing": label,
        "status": status,
        "fields": [k for k, v in product.items() if v],
        "error": (result.get("error") or {}).get("code"),
        "seconds": round(elapsed, 2),
        "cpu_seconds": round(cpu_used / 1e6, 3),
        "stage_peaks_mib": stages,
        "container_peak_mib": round(int((CGROUP / "memory.peak").read_text()) / 2**20, 1),
        "idle_mib": idle,
        "end_mib": end,
        "settled_mib": memory(),
        "anon_mib": round(counter("memory.stat", "anon") / 2**20, 1),
        "remaining_processes": remaining_processes(),
        "oom_kills": counter("memory.events", "oom_kill") - kills,
    }
    print(json.dumps(report), flush=True)
    return report


async def benchmark(labels):
    os.environ["SCRAPER_API_KEY"] = secrets.token_urlsafe(32)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=8000, access_log=False))
    serving = asyncio.create_task(server.serve())
    try:
        while not server.started:
            if serving.done():
                raise RuntimeError("Local benchmark server failed to start.")
            await asyncio.sleep(0.05)
        return [await profile(label) for label in labels]
    finally:
        server.should_exit = True
        await serving


if __name__ == "__main__":
    asyncio.run(benchmark(sys.argv[1:]))
