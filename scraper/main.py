import asyncio
import logging
import os
from secrets import compare_digest
from time import monotonic
from typing import Annotated, Literal

from curl_cffi.requests.exceptions import Timeout as CurlTimeout
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.security import APIKeyHeader
from patchright.async_api import TimeoutError as BrowserTimeout
from pydantic import BaseModel, Field

from outbound import UnsafeDestination, product_url
from products import MarketplaceDnsTimeout, Product, UpstreamError, scrape


app = FastAPI(title="Decision Workspace Marketplace Scraper")
logger = logging.getLogger("uvicorn.error")
logging.getLogger("scrapling").setLevel(logging.CRITICAL)
scrape_slot = asyncio.Lock()
scraper_key_header = APIKeyHeader(name="X-API-Key", auto_error=False)


class ScrapeRequest(BaseModel):
    url: str = Field(min_length=1, max_length=4096)


class ScrapeError(BaseModel):
    code: str
    message: str


class ScrapeResponse(BaseModel):
    marketplace: Literal["tiktok", "tokopedia", "shopee"] | None = None
    url: str | None = None
    product: Product | None = None
    error: ScrapeError | None = None


def failure(code: str, message: str, marketplace=None) -> ScrapeResponse:
    return ScrapeResponse(marketplace=marketplace, error=ScrapeError(code=code, message=message))


class ScrapeAuthError(HTTPException):
    pass


@app.exception_handler(ScrapeAuthError)
async def auth_error(_request: Request, error: ScrapeAuthError) -> JSONResponse:
    return JSONResponse(error.detail, status_code=error.status_code, headers=error.headers)


async def require_scraper_key(key: Annotated[str | None, Depends(scraper_key_header)]) -> None:
    configured_key = os.getenv("SCRAPER_API_KEY")
    if not configured_key or not configured_key.strip():
        raise ScrapeAuthError(
            status_code=503,
            detail=failure("scraper_unavailable", "Scraping is unavailable.").model_dump(),
        )
    if key is None or not compare_digest(key.encode("utf-8"), configured_key.encode("utf-8")):
        raise ScrapeAuthError(
            status_code=401,
            detail=failure("unauthorized", "A valid API key is required.").model_dump(),
            headers={"WWW-Authenticate": "APIKey"},
        )


@app.exception_handler(RequestValidationError)
async def invalid_request(_request: Request, _error: RequestValidationError) -> JSONResponse:
    result = failure("invalid_request", "Supply a product URL in the JSON 'url' field.")
    return JSONResponse(result.model_dump(), status_code=422)


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/scrape", response_model=ScrapeResponse, dependencies=[Depends(require_scraper_key)])
async def scrape_product(request: ScrapeRequest, response: Response) -> ScrapeResponse:
    try:
        url, marketplace, _ = product_url(request.url.strip())
    except UnsafeDestination as error:
        response.status_code = 400
        return failure("invalid_url", str(error))

    if scrape_slot.locked():
        response.status_code = 429
        response.headers["Retry-After"] = "5"
        return failure("busy", "A scrape is already running. Try again shortly.", marketplace)

    async with scrape_slot:
        started = monotonic()
        try:
            resolved_url, product = await scrape(url, marketplace)
            return ScrapeResponse(marketplace=marketplace, url=resolved_url, product=product)
        except (TimeoutError, CurlTimeout, BrowserTimeout) as error:
            reason = "dns_timeout" if isinstance(error, MarketplaceDnsTimeout) else "upstream_timeout"
            logger.warning(
                "%s scrape timed out reason=%s elapsed_ms=%d",
                marketplace, reason, (monotonic() - started) * 1000,
            )
            response.status_code = 504
            return failure("upstream_timeout", "The marketplace took too long to respond.", marketplace)
        except (UnsafeDestination, UpstreamError) as error:
            reason = error.reason if isinstance(error, UpstreamError) else "rejected_destination"
            logger.info(
                "%s upstream rejected reason=%s elapsed_ms=%d",
                marketplace, reason, (monotonic() - started) * 1000,
            )
            response.status_code = 502
            return failure("upstream_error", str(error), marketplace)
        except Exception as error:
            logger.warning("%s scrape failed (%s)", marketplace, type(error).__name__)
            response.status_code = 502
            return failure("upstream_error", "Could not read the marketplace product.", marketplace)
