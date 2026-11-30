"""Track when the current Spotify refresh token was granted.

spotipy overwrites `tokens/.spotify_cache` on every hourly access-token refresh,
so the cache file's mtime reflects the last hourly refresh rather than when the
OAuth grant was created. We keep a tiny sidecar file (`.spotify_token_meta.json`)
keyed by a SHA-256 fingerprint of `refresh_token`: whenever the refresh token
changes (re-auth or rotation), the clock resets automatically.
"""

from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path

META_FILENAME = ".spotify_token_meta.json"


def _sha256(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _meta_path_for(cache_path: Path) -> Path:
    return cache_path.parent / META_FILENAME


def _read_refresh_token(cache_path: Path) -> str | None:
    if not cache_path.exists():
        return None
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    token = data.get("refresh_token")
    return str(token) if token else None


def _write_meta(meta_path: Path, token_hash: str, issued_at: datetime) -> None:
    payload = {
        "refresh_token_sha256": token_hash,
        "issued_at": issued_at.astimezone(timezone.utc).isoformat(),
    }
    tmp_path = meta_path.with_name(f"{meta_path.name}.tmp.{os.getpid()}")
    tmp_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, meta_path)


def record_spotify_token_issued(
    cache_path: Path,
    issued_at: datetime | None = None,
) -> datetime | None:
    """Persist the grant timestamp for the refresh_token currently in cache_path."""
    refresh_token = _read_refresh_token(cache_path)
    if not refresh_token:
        return None
    ts = (issued_at or datetime.now(tz=timezone.utc)).astimezone(timezone.utc)
    _write_meta(_meta_path_for(cache_path), _sha256(refresh_token), ts)
    return ts


def get_or_init_spotify_token_age(
    cache_path: Path,
    *,
    persist: bool = True,
) -> tuple[datetime, int] | None:
    """Return `(issued_at, age_days)` for the current Spotify refresh token.

    If the sidecar metadata is missing or its refresh_token hash does not match
    `.spotify_cache` (first run or newly rotated grant), initializes `issued_at`
    to now (UTC) and persists the sidecar when `persist=True`.
    """
    refresh_token = _read_refresh_token(cache_path)
    if not refresh_token:
        return None

    now = datetime.now(tz=timezone.utc)
    token_hash = _sha256(refresh_token)
    meta_path = _meta_path_for(cache_path)

    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if meta.get("refresh_token_sha256") == token_hash and meta.get("issued_at"):
                issued_at = datetime.fromisoformat(meta["issued_at"])
                if issued_at.tzinfo is None:
                    issued_at = issued_at.replace(tzinfo=timezone.utc)
                else:
                    issued_at = issued_at.astimezone(timezone.utc)
                age_days = max(0, int((now - issued_at).total_seconds() // 86400))
                return issued_at, age_days
        except (OSError, ValueError, json.JSONDecodeError):
            pass

    if persist:
        _write_meta(meta_path, token_hash, now)
    return now, 0
