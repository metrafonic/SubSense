"""Optional web auth — a single password gate, no external deps.

When web_auth.enabled is false (e.g. behind an auth proxy) everything is open.
Passwords are stored as pbkdf2 hashes in config; the session cookie is an HMAC
over a per-install key kept in /data/secrets. The token embeds an expiry and a
fingerprint of the current password hash, so it rotates out when the password
changes and cannot be replayed forever."""
from __future__ import annotations

import hashlib
import hmac
import time

from . import config as cfgmod

PBKDF2_ROUNDS = 600_000          # OWASP-current for pbkdf2-sha256
TOKEN_TTL = 7 * 24 * 3600        # a session cookie lasts a week


def _session_key() -> bytes:
    import secrets
    ref = "secret:session_key"
    val = cfgmod.resolve_secret(ref)
    if not val:
        val = secrets.token_hex(32)
        cfgmod.set_secret("session_key", val)
    return val.encode()


def hash_password(pw: str) -> str:
    import secrets
    salt = secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt.encode(), PBKDF2_ROUNDS).hex()
    return f"pbkdf2${PBKDF2_ROUNDS}${salt}${h}"


def verify_password(pw: str, stored: str) -> bool:
    parts = stored.split("$")
    try:
        if len(parts) == 4:          # pbkdf2$rounds$salt$hash
            _, rounds_s, salt, h = parts
            rounds = int(rounds_s)
        elif len(parts) == 3:        # legacy pbkdf2$salt$hash (120k rounds)
            _, salt, h = parts
            rounds = 120_000
        else:
            return False
    except ValueError:
        return False
    calc = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt.encode(), rounds).hex()
    return hmac.compare_digest(calc, h)


def _fingerprint(password_hash: str) -> str:
    return hashlib.sha256((password_hash or "").encode()).hexdigest()[:16]


def _sign(msg: str) -> str:
    return hmac.new(_session_key(), msg.encode(), hashlib.sha256).hexdigest()


def make_token(password_hash: str) -> str:
    exp = int(time.time()) + TOKEN_TTL
    msg = f"{_fingerprint(password_hash)}:{exp}"
    return f"{msg}:{_sign(msg)}"


def valid_token(token: str, password_hash: str) -> bool:
    if not token:
        return False
    try:
        fp, exp, sig = token.split(":")
    except ValueError:
        return False
    msg = f"{fp}:{exp}"
    if not hmac.compare_digest(sig, _sign(msg)):
        return False
    try:
        if int(exp) < int(time.time()):
            return False
    except ValueError:
        return False
    return hmac.compare_digest(fp, _fingerprint(password_hash))
