"""Run one public listing per disposable, resource-limited Docker container."""

import asyncio
import json
import os
from pathlib import Path
import secrets
import sys
from time import monotonic
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import uvicorn

from main import app


LISTINGS = {
    "trondheim": "https://tk.tokopedia.com/ZSpuKfdyw/",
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


async def benchmark(label):
    os.environ["SCRAPER_API_KEY"] = secrets.token_urlsafe(32)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=8000, access_log=False))
    serving = asyncio.create_task(server.serve())
    try:
        while not server.started:
            if serving.done():
                raise RuntimeError("Local benchmark server failed to start.")
            await asyncio.sleep(0.05)
        cpu = counter("cpu.stat", "usage_usec")
        start = monotonic()
        status, result = await asyncio.to_thread(request_product, LISTINGS[label])
        elapsed = monotonic() - start
        product = result.get("product") or {}
        print(json.dumps({
            "listing": label,
            "status": status,
            "fields": [k for k, v in product.items() if v],
            "error": (result.get("error") or {}).get("code"),
            "seconds": round(elapsed, 2),
            "cpu_seconds": round((counter("cpu.stat", "usage_usec") - cpu) / 1e6, 3),
            "peak_mib": round(int((CGROUP / "memory.peak").read_text()) / 2**20, 1),
            "oom_kills": counter("memory.events", "oom_kill"),
        }), flush=True)
    finally:
        server.should_exit = True
        await serving


if __name__ == "__main__":
    asyncio.run(benchmark(sys.argv[1]))
