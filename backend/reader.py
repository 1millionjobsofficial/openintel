"""Fetch one public web page and extract its article text.

The server fetches addresses supplied by users, so every hop is restricted to public
IP addresses (no access to the host, private network or cloud metadata).
"""
import asyncio
import io
import ipaddress
import socket
from urllib.parse import urljoin, urlsplit, urlunsplit
from urllib.robotparser import RobotFileParser

import httpx
import trafilatura
from pypdf import PdfReader

from providers import USER_AGENT

MAX_BYTES = 6_000_000
MAX_PDF_PAGES = 30
MAX_CHARS = 8000


class ReadError(Exception):
    pass


async def public_ip(host, port):
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        addresses = [ipaddress.ip_address(i[4][0].split("%")[0]) for i in infos]
    except (OSError, ValueError):
        raise ReadError("That address could not be found.")
    if not addresses or not all(a.is_global and not a.is_multicast for a in addresses):
        raise ReadError("That address is not a public website.")
    return str(addresses[0])


async def get(client, url):
    """GET without following redirects, connecting to the exact address that was checked."""
    try:
        parts = urlsplit(url)
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError:
        raise ReadError("That address is not valid.")
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or port not in (80, 443):
        raise ReadError("Only ordinary public web addresses can be read.")
    ip = await public_ip(parts.hostname, port)
    netloc = f"[{ip}]" if ":" in ip else ip
    if parts.port:
        netloc += f":{port}"
    request = client.build_request(
        "GET", urlunsplit((parts.scheme, netloc, parts.path or "/", parts.query, "")),
        headers={"Host": parts.netloc, "Accept-Encoding": "identity"}, extensions={"sni_hostname": parts.hostname})
    response = await client.send(request, stream=True)
    try:
        body = b""
        if response.headers.get("content-encoding", "identity") != "identity":
            raise ReadError("The site sent compressed data, which is not read.")
        async for chunk in response.aiter_raw():
            body += chunk
            if len(body) > MAX_BYTES:
                raise ReadError("The page is too large to read.")
    finally:
        await response.aclose()
    return response, body


async def fetch(client, url, check_robots=True):
    for _ in range(4):
        if check_robots:
            await allowed_by_robots(client, url)
        response, body = await get(client, url)
        if response.status_code in (301, 302, 303, 307, 308) and "location" in response.headers:
            url = urljoin(url, response.headers["location"])
            continue
        return response, body
    raise ReadError("Too many redirects.")


async def allowed_by_robots(client, url):
    response, body = await fetch(client, urljoin(url, "/robots.txt"), check_robots=False)
    if response.status_code in (401, 403) or response.status_code >= 500:
        raise ReadError("The site does not permit automated reading.")
    if response.status_code == 200:
        rules = RobotFileParser()
        rules.parse(body.decode("utf-8", "replace").splitlines())
        if not rules.can_fetch("OPENINTEL", url):
            raise ReadError("The site's robots.txt does not permit reading this page.")


def pdf_text(body):
    try:
        out, size = [], 0
        for page in PdfReader(io.BytesIO(body)).pages[:MAX_PDF_PAGES]:
            out.append(page.extract_text() or "")
            size += len(out[-1])
            if size >= MAX_CHARS:
                break
        return "\n".join(out).strip()
    except Exception:  # damaged or encrypted files
        return ""


async def read(url, transport=None, max_chars=MAX_CHARS):
    try:
        async with asyncio.timeout(25):
            async with httpx.AsyncClient(timeout=10, headers={"User-Agent": USER_AGENT}, trust_env=False,
                                         transport=transport) as client:
                response, body = await fetch(client, url)
    except (httpx.HTTPError, TimeoutError):
        raise ReadError("The page could not be reached.")
    if response.status_code != 200:
        raise ReadError(f"The site returned HTTP {response.status_code}.")
    kind = response.headers.get("content-type", "")
    if "pdf" in kind:
        content = await asyncio.to_thread(pdf_text, body)
    elif "html" in kind:
        content = await asyncio.to_thread(trafilatura.extract, body, include_comments=False)
    else:
        raise ReadError("Only web pages and PDF files can be read.")
    if not content:
        raise ReadError("No text could be extracted. Scanned PDFs are not supported.")
    return content[:max_chars]
