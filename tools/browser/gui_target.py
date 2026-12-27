"""Validate graphical browser entry URLs before launch and inside the unit."""
from pathlib import Path
from urllib.parse import urlsplit
import ipaddress
import re
import socket


def public_host(url):
    if len(url) > 2048 or re.search(r'[\s\\\x00-\x1f\x7f]', url):
        raise ValueError('invalid_url')
    parsed = urlsplit(url)
    host = parsed.hostname or ''
    if (parsed.scheme != 'https' or parsed.netloc.lower() not in (host, host + ':443')
            or len(host) > 253 or not re.fullmatch(
                r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}', host)
            or host.endswith(('.localhost', '.local', '.internal', '.home.arpa'))):
        raise ValueError('invalid_url')
    ips = {ipaddress.ip_address(row[4][0])
           for row in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)}
    if not ips or any(not ip.is_global or ip.is_multicast or ip.is_reserved for ip in ips):
        raise ValueError('non_public_address')
    return host


def use_saved_profile(host):
    # A deployment may bind its existing profile to one explicit hostname.
    config = Path(__file__).resolve().with_name('profile-host')
    return config.is_file() and config.read_text().strip() == host
