"""URL admission and outbound connections restricted to public marketplace addresses."""

import asyncio
import ipaddress
import re
import socket
from contextlib import asynccontextmanager
from urllib.parse import urlsplit, urlunsplit


MARKETPLACE_HOSTS = {
    "tiktok": {"tiktok.com", "www.tiktok.com", "shop.tiktok.com", "tiktokshop.com",
               "www.tiktokshop.com", "vt.tiktok.com", "vm.tiktok.com",
               "vt.tokopedia.com", "shop-id.tokopedia.com"},
    "tokopedia": {"tokopedia.com", "www.tokopedia.com", "m.tokopedia.com", "tk.tokopedia.com"},
    "shopee": {"shopee.co.id", "www.shopee.co.id", "s.shopee.co.id", "shp.ee"},
}
HOST_MARKETPLACE = {
    host: marketplace for marketplace, hosts in MARKETPLACE_HOSTS.items() for host in hosts
}
HOSTNAME = re.compile(r"[a-z0-9.-]+")


class UnsafeDestination(ValueError):
    pass


def product_url(value: str, expected: str | None = None) -> tuple[str, str, str]:
    if len(value) > 4096 or any(ord(c) <= 32 or ord(c) == 127 or c == "\\" for c in value):
        raise UnsafeDestination("Invalid product URL.")
    try:
        parts = urlsplit(value)
        host = parts.hostname
        valid_authority = host and parts.netloc.lower() in {host, f"{host}:443"}
    except ValueError as error:
        raise UnsafeDestination("Invalid product URL.") from error
    marketplace = HOST_MARKETPLACE.get(host)
    if parts.scheme != "https" or not valid_authority or not marketplace:
        raise UnsafeDestination("Use an HTTPS product URL from TikTok Shop, Tokopedia, or Shopee Indonesia.")
    if expected and marketplace != expected:
        raise UnsafeDestination("The link redirected to a different marketplace.")
    return urlunsplit(("https", host, parts.path or "/", parts.query, "")), marketplace, host


async def public_addresses(host: str) -> list[str]:
    loop = asyncio.get_running_loop()
    addresses = await asyncio.wait_for(
        loop.getaddrinfo(host, 443, type=socket.SOCK_STREAM), timeout=4
    )
    ips = list(dict.fromkeys(entry[4][0] for entry in addresses))
    for ip in ips:
        addr = ipaddress.ip_address(ip)
        # Reject transition ranges that can embed a private IPv4 destination.
        if not addr.is_global or addr.is_multicast or addr.is_reserved or (
            addr.version == 6 and (
                addr.ipv4_mapped or addr.sixtofour or addr.teredo
                or addr in ipaddress.ip_network("64:ff9b::/96")
            )
        ):
            raise UnsafeDestination("Marketplace host did not resolve exclusively to public addresses.")
    if not ips:
        raise UnsafeDestination("Marketplace host did not resolve to a public address.")
    return ips


def tokopedia_browser_host(host: str) -> bool:
    return bool(HOSTNAME.fullmatch(host)) and any(
        host == domain or host.endswith("." + domain)
        for domain in ("tokopedia.com", "tokopedia-static.net")
    )


async def relay(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    remaining = 16 * 1024 * 1024
    while chunk := await reader.read(64 * 1024):
        remaining -= len(chunk)
        if remaining < 0:
            return
        writer.write(chunk)
        await writer.drain()


@asynccontextmanager
async def browser_proxy():
    """CONNECT-only loopback proxy. Chromium never connects to the DNS name directly."""
    connections: set[asyncio.Task] = set()

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        if len(connections) >= 24:
            writer.close()
            return
        task = asyncio.current_task()
        connections.add(task)
        upstream = None
        pumps = []
        try:
            headers = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=4)
            method, authority, version = headers.split(b"\r\n", 1)[0].decode("ascii").split()
            host, separator, port = authority.lower().rpartition(":")
            if (method != "CONNECT" or separator != ":" or port != "443"
                    or version not in {"HTTP/1.0", "HTTP/1.1"} or not tokopedia_browser_host(host)):
                raise UnsafeDestination("Browser destination is outside the Tokopedia allowlist.")
            ips = await public_addresses(host)
            for ip in ips:
                try:
                    remote, upstream = await asyncio.wait_for(
                        asyncio.open_connection(ip, 443, flags=socket.AI_NUMERICHOST), timeout=3
                    )
                    break
                except (OSError, TimeoutError):
                    continue
            if upstream is None:
                raise OSError("Unable to connect to browser destination.")
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()
            pumps = [
                asyncio.create_task(relay(reader, upstream)),
                asyncio.create_task(relay(remote, writer)),
            ]
            await asyncio.wait(pumps, return_when=asyncio.FIRST_COMPLETED)
        except (ValueError, OSError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            if upstream is None:
                writer.write(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
        finally:
            if upstream is not None:
                upstream.close()
            writer.close()
            for pump in pumps:
                pump.cancel()
            if pumps:
                await asyncio.gather(*pumps, return_exceptions=True)
            connections.discard(task)

    server = await asyncio.start_server(handle, "127.0.0.1", 0, limit=8192)
    try:
        yield f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
    finally:
        server.close()
        await server.wait_closed()
        active = list(connections)
        for task in active:
            task.cancel()
        await asyncio.gather(*active, return_exceptions=True)
