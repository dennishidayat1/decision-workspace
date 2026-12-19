"""Run sequential checks against the isolated Render scraper. Never follow redirects."""

import argparse
import json
import os
import re
import secrets
from datetime import datetime, timezone
from time import perf_counter, sleep

import httpx

from benchmark_live import LISTINGS as LOCAL_LISTINGS


FIELDS = ("name", "price", "original_price", "image", "description")
TEST_HOST = re.compile(r"decision-workspace-scraper-lab(?:-[a-z0-9]{4,12})?\.onrender\.com")
LISTINGS = {
    **LOCAL_LISTINGS,
    "erigo": (
        "https://www.tokopedia.com/erigo/"
        "erigo-chino-pants-paul-light-grey-celana-panjang-chino-unisex-1732039544892262181"
    ),
    "3second": (
        "https://www.tokopedia.com/3second/"
        "3second-kaos-pria-lengan-pendek-katun-regular-fit-ol-c360723-1729665384942439018"
    ),
    "jenang": "https://vt.tokopedia.com/t/ZS9yaCPyc2xUW-PdcOY/",
    "halvora": "https://s.shopee.co.id/9pflv9y7V9",
    "pouch": "https://s.shopee.co.id/AAFUvtqyAH",
    "hana": (
        "https://shopee.co.id/Hana-Fashion-Megan-Top-Basic-Top-Fitted-Wanita-Atasan-V-neck-"
        "Lengan-3-4-Korean-Top-TS802-i.171615412.45259751985"
    ),
    "serum": (
        "https://shopee.co.id/GLOW-FX-Glow-Bomb-Serum-20ml-19-Brightening-Power-Serum-"
        "Glowing-Samarkan-Noda-Hitam-Bekas-Jerawat-i.1418365655.51209633461"
    ),
}


def probe(client, label, url=None, key=None):
    started = perf_counter()
    report = {"case": label, "utc": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    try:
        if url is None:
            response = client.get("/health")
        else:
            headers = {"X-API-Key": key} if key else {}
            response = client.post("/scrape", json={"url": url}, headers=headers)
        report["http"] = response.status_code
        body = response.json()
        if not isinstance(body, dict):
            raise ValueError
        if url is None:
            report["healthy"] = body.get("status") == "ok"
        else:
            product = body.get("product") or {}
            report["fields"] = [field for field in FIELDS if product.get(field)]
            code = (body.get("error") or {}).get("code")
            if code in {"unauthorized", "invalid_url", "upstream_error", "upstream_timeout",
                        "scraper_unavailable", "busy"}:
                report["error"] = code
    except (httpx.HTTPError, ValueError, AttributeError) as exc:
        report["failure"] = type(exc).__name__
    report["seconds"] = round(perf_counter() - started, 3)
    print(json.dumps(report), flush=True)
    return report


def run(client, key, labels):
    started = perf_counter()
    health = probe(client, "first-health")
    # A sleeping Render worker can briefly return a gateway error. Only the
    # public readiness probe is safe to repeat, never a product request.
    if health.get("http") in (502, 503, 504):
        sleep(5)
        health = probe(client, "retry-health")
    if health.get("http") != 200 or not health.get("healthy"):
        raise SystemExit("Health check failed.")
    print(json.dumps({"ready_seconds": round(perf_counter() - started, 3)}), flush=True)
    # A reserved, unsupported URL verifies authorization without marketplace traffic.
    for label, supplied, expected, code in (
        ("missing-key", None, 401, "unauthorized"),
        ("wrong-key", secrets.token_urlsafe(32), 401, "unauthorized"),
        ("valid-key", key, 400, "invalid_url"),
    ):
        result = probe(client, label, "https://example.invalid/product", supplied)
        if result.get("http") != expected or result.get("error") != code:
            raise SystemExit("Authentication check failed.")
    for label in labels:
        result = probe(client, label, LISTINGS[label], key)
        if result.get("http") in (401, 403, 429, 503) or result.get("failure"):
            raise SystemExit("Service unavailable or unexpected response. Check service logs.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("host", help="Verified lab hostname from Render, without a scheme or path")
    parser.add_argument("labels", nargs="+", choices=LISTINGS)
    args = parser.parse_args()
    if not TEST_HOST.fullmatch(args.host):
        parser.error("Only the isolated Render lab hostname is accepted.")
    key = os.environ.get("SCRAPER_LAB_API_KEY", "")
    if not key.strip():
        parser.error("SCRAPER_LAB_API_KEY is required.")
    with httpx.Client(base_url=f"https://{args.host}", timeout=150, trust_env=False,
                      follow_redirects=False) as client:
        run(client, key, args.labels)
