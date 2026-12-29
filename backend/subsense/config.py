"""Config + secret persistence. Config lives in /data/config.json; secrets live
as individual 0600 files under /data/secrets, referenced from config as
"secret:<name>" (or "env:<VAR>" to read from the environment). Raw secrets are
never written into config.json."""
from __future__ import annotations

import json
import os
import stat
from pathlib import Path
from typing import Optional

from .models import AppConfig

DATA_DIR = Path(os.environ.get("SUBSENSE_DATA", "/data"))
CONFIG_PATH = DATA_DIR / "config.json"
SECRETS_DIR = DATA_DIR / "secrets"


def _ensure_dirs() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    SECRETS_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(SECRETS_DIR, stat.S_IRWXU)  # 0700
    except OSError:
        pass


def load_config() -> AppConfig:
    if CONFIG_PATH.exists():
        with open(CONFIG_PATH, "r", encoding="utf-8") as fh:
            return AppConfig.from_dict(json.load(fh))
    return AppConfig()


def save_config(cfg: AppConfig) -> None:
    _ensure_dirs()
    tmp = CONFIG_PATH.with_suffix(".tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cfg.to_dict(), fh, indent=2)
    tmp.replace(CONFIG_PATH)


def set_secret(name: str, value: str) -> str:
    """Store a secret and return its reference for config."""
    _ensure_dirs()
    p = SECRETS_DIR / name
    with open(p, "w", encoding="utf-8") as fh:
        fh.write(value)
    try:
        os.chmod(p, stat.S_IRUSR | stat.S_IWUSR)  # 0600
    except OSError:
        pass
    return f"secret:{name}"


def resolve_secret(ref: Optional[str]) -> Optional[str]:
    """Resolve a 'secret:<name>' or 'env:<VAR>' reference to its value."""
    if not ref:
        return None
    if ref.startswith("env:"):
        return os.environ.get(ref[4:])
    if ref.startswith("secret:"):
        p = SECRETS_DIR / ref[7:]
        if p.exists():
            return p.read_text(encoding="utf-8")
        return None
    # bare value (discouraged, but accepted for flexibility)
    return ref
