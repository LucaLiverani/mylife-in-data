"""OAuth token expiry monitoring (Google + Spotify) with pre-expiry email alerts.

Observed refresh-token lifetimes in this deployment:
  - Google `portability`: hard 180-day cap (Google Data Portability limit).
  - Spotify:              ~180-day refresh-token lifetime.
  - Google `standard`:    long-lived in Production GCP apps (only revoked on
                          6 months of inactivity, password change, or manual
                          revoke); 7-day hard expiry if the GCP app drops back
                          to Testing publishing status.

This module runs daily at 09:00 UTC (`google_token_health_schedule`) and checks
both providers. When a token crosses its warning threshold (default: 165 days,
giving 15 days notice before the 180-day mark), it writes a row to `auth.alerts`
AND posts an `OAuthTokenExpiring` warning alert to Alertmanager, which emails
through the single `alert-mailer` egress (repeat every 48h while still expiring,
no resolved-email noise once rotated).

Re-auth paths:
  - Google:  https://<DOMAIN>/api/internal/google-auth-redirect?group=portability
  - Spotify: ssh <VM> 'cd ~/mylife-in-data && .venv/bin/python ingestion/spotify/authenticate_local.py'
"""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

from dagster import (
    AssetSelection,
    DefaultScheduleStatus,
    ScheduleDefinition,
    asset,
    define_asset_job,
)

DEFAULT_PORTABILITY_LIFETIME_DAYS = 180
DEFAULT_SPOTIFY_LIFETIME_DAYS = 180
DEFAULT_STANDARD_IDLE_ALERT_DAYS = 150
DEFAULT_SPOTIFY_CACHE_PATH = "/opt/dagster/tokens/.spotify_cache"


def _standard_alert_threshold_days() -> int:
    return int(os.environ.get("GOOGLE_TOKEN_AGE_ALERT_DAYS", "90"))


def _portability_alert_threshold_days() -> int:
    return int(os.environ.get("GOOGLE_PORTABILITY_TOKEN_ALERT_DAYS", "165"))


def _spotify_alert_threshold_days() -> int:
    return int(os.environ.get("SPOTIFY_TOKEN_AGE_ALERT_DAYS", "165"))


def _google_reauth_url(scope_group: str) -> str:
    redirect_uri = os.environ.get("GOOGLE_REDIRECT_URI", "").strip()
    if redirect_uri and "/google-auth-callback" in redirect_uri:
        base = redirect_uri.replace("/google-auth-callback", "/google-auth-redirect")
        return f"{base}?group={scope_group}"
    return f"https://<DOMAIN>/api/internal/google-auth-redirect?group={scope_group}"


def _post_token_expiring_alert(
    context,
    *,
    provider: str,
    summary: str,
    description: str,
) -> bool:
    """Post an OAuthTokenExpiring warning alert to Alertmanager (single email egress).

    Sets `endsAt` to 26h from now (just past the next daily 09:00 UTC check) so
    Alertmanager treats consecutive daily warnings as one ongoing alert and
    applies `repeat_interval: 48h` without auto-resolving after 5 minutes.
    """
    am_url = os.environ.get("ALERTMANAGER_URL", "").rstrip("/")
    if not am_url:
        context.log.info("ALERTMANAGER_URL not set; skipping email alert for %s", provider)
        return False
    try:
        import requests

        now = datetime.now(tz=timezone.utc)
        ends_at = (now + timedelta(hours=26)).strftime("%Y-%m-%dT%H:%M:%SZ")
        resp = requests.post(
            f"{am_url}/api/v2/alerts",
            json=[
                {
                    "labels": {
                        "alertname": "OAuthTokenExpiring",
                        "severity": "warning",
                        "provider": provider,
                    },
                    "annotations": {
                        "summary": summary,
                        "description": description,
                    },
                    "endsAt": ends_at,
                }
            ],
            timeout=10,
        )
        resp.raise_for_status()
        context.log.info("Posted OAuthTokenExpiring alert to Alertmanager (provider=%s)", provider)
        return True
    except Exception as exc:  # never fail the check asset on alert transport error
        context.log.error("Failed to post OAuthTokenExpiring alert for %s: %s", provider, exc)
        return False


def _record_auth_alert(context, *, kind: str, account_email: str, message: str) -> None:
    from ingestion._shared.clickhouse import insert_rows

    try:
        insert_rows(
            "alerts",
            [{"kind": kind, "account_email": account_email, "message": message}],
            database="auth",
            column_names=["kind", "account_email", "message"],
        )
    except Exception as exc:
        context.log.error("Failed to write auth.alerts row (%s): %s", kind, exc)


@asset(
    group_name="google",
    description="Pre-expiry health check for Google OAuth tokens (emails before 180-day portability cap).",
)
def google_token_health(context) -> dict:
    """Inspect active auth.google_tokens rows per scope_group and alert before expiry."""
    from ingestion._shared.clickhouse import get_client

    portability_threshold = _portability_alert_threshold_days()
    standard_threshold = _standard_alert_threshold_days()
    configured_email = (os.environ.get("GOOGLE_ACCOUNT_EMAIL") or "").strip()
    is_writer = os.environ.get("MYLIFE_TOKEN_WRITER") == "1"

    client = get_client()
    checked = 0
    alerts_raised = 0

    for scope_group in ("portability", "standard"):
        where_parts = ["scope_group = %(group)s"]
        params: dict = {"group": scope_group}
        if configured_email:
            where_parts.append("account_email = %(email)s")
            params["email"] = configured_email

        rows = client.query(
            f"""
            SELECT account_email, issued_at, _updated_at,
                   dateDiff('day', issued_at, now()) AS age_days,
                   dateDiff('day', _updated_at, now()) AS idle_days
            FROM auth.google_tokens FINAL
            WHERE {' AND '.join(where_parts)}
            ORDER BY _updated_at DESC
            LIMIT 1
            """,
            parameters=params,
        ).result_rows

        if not rows:
            context.log.warning(
                "No auth.google_tokens row found for scope_group=%r (email=%r)",
                scope_group,
                configured_email or "any",
            )
            continue

        checked += 1
        email, issued_at, updated_at, age_days, idle_days = rows[0]
        context.log.info(
            "Google %s token (%s): age=%dd (issued %s), last_refresh=%dd ago (%s)",
            scope_group,
            email,
            age_days,
            issued_at,
            idle_days,
            updated_at,
        )

        reauth_url = _google_reauth_url(scope_group)
        should_alert = False
        summary = ""
        message = ""

        if scope_group == "portability":
            if age_days >= portability_threshold:
                days_left = max(0, DEFAULT_PORTABILITY_LIFETIME_DAYS - age_days)
                should_alert = True
                summary = (
                    f"Google Data Portability token expires in ~{days_left}d "
                    f"(age {age_days}d / {DEFAULT_PORTABILITY_LIFETIME_DAYS}d)"
                )
                message = (
                    f"Google Data Portability refresh token for {email} is {age_days} day(s) old "
                    f"(issued {issued_at}; Google caps Data Portability grants at ~{DEFAULT_PORTABILITY_LIFETIME_DAYS}d). "
                    f"Re-auth before expiry: {reauth_url}"
                )
        else:
            # In Testing mode (threshold <= 7), Google hard-expires all refresh
            # tokens after 7 days. In Production mode, standard tokens stay valid
            # indefinitely as long as they are used within 6 months.
            if standard_threshold <= 7 and age_days >= standard_threshold:
                days_left = max(0, 7 - age_days)
                should_alert = True
                summary = f"Google standard token expires in ~{days_left}d (Testing mode, age {age_days}d)"
                message = (
                    f"Google standard refresh token for {email} is {age_days} day(s) old "
                    f"(threshold {standard_threshold}d). Re-auth: {reauth_url}"
                )
            elif idle_days >= DEFAULT_STANDARD_IDLE_ALERT_DAYS:
                days_left = max(0, 180 - idle_days)
                should_alert = True
                summary = f"Google standard token unused for {idle_days}d (~{days_left}d until inactivity revoke)"
                message = (
                    f"Google standard refresh token for {email} has not refreshed in {idle_days} day(s) "
                    f"(last refresh {updated_at}). Re-auth: {reauth_url}"
                )

        if should_alert:
            if is_writer:
                _record_auth_alert(
                    context,
                    kind="token_expiring",
                    account_email=email,
                    message=message,
                )
                _post_token_expiring_alert(
                    context,
                    provider=f"google_{scope_group}",
                    summary=summary,
                    description=message,
                )
                alerts_raised += 1
            else:
                context.log.info(
                    "Skipping alert (MYLIFE_TOKEN_WRITER!=1); would have alerted: %s",
                    summary,
                )

    context.log.info(
        "Checked %d Google token(s), raised %d alert(s) (portability_threshold=%dd, writer=%s)",
        checked,
        alerts_raised,
        portability_threshold,
        is_writer,
    )
    return {
        "checked": checked,
        "alerts_raised": alerts_raised,
        "portability_threshold_days": portability_threshold,
    }


@asset(
    group_name="spotify",
    description="Pre-expiry health check for Spotify OAuth refresh token (emails before ~180-day expiry).",
)
def spotify_token_health(context) -> dict:
    """Track Spotify refresh-token age via sidecar metadata and alert before expiry."""
    from ingestion.spotify.token_meta import get_or_init_spotify_token_age

    threshold = _spotify_alert_threshold_days()
    is_writer = os.environ.get("MYLIFE_TOKEN_WRITER") == "1"
    cache_path = Path(os.environ.get("SPOTIFY_CACHE_PATH", DEFAULT_SPOTIFY_CACHE_PATH))

    result = get_or_init_spotify_token_age(cache_path, persist=is_writer)
    if result is None:
        context.log.warning("Spotify token cache missing or unreadable at %s", cache_path)
        return {"checked": 0, "alerts_raised": 0, "threshold_days": threshold}

    issued_at, age_days = result
    context.log.info(
        "Spotify refresh token: age=%dd (tracked since %s, threshold=%dd)",
        age_days,
        issued_at.isoformat(),
        threshold,
    )

    alerts_raised = 0
    if age_days >= threshold:
        days_left = max(0, DEFAULT_SPOTIFY_LIFETIME_DAYS - age_days)
        summary = (
            f"Spotify refresh token expires in ~{days_left}d "
            f"(age {age_days}d / {DEFAULT_SPOTIFY_LIFETIME_DAYS}d)"
        )
        message = (
            f"Spotify refresh token is {age_days} day(s) old (tracked since {issued_at.date().isoformat()}; "
            f"observed lifetime ~{DEFAULT_SPOTIFY_LIFETIME_DAYS}d). Re-auth on the VM before it revokes: "
            "ssh <VM> 'cd ~/mylife-in-data && .venv/bin/python ingestion/spotify/authenticate_local.py'"
        )
        if is_writer:
            _record_auth_alert(
                context,
                kind="token_expiring",
                account_email="spotify",
                message=message,
            )
            _post_token_expiring_alert(
                context,
                provider="spotify",
                summary=summary,
                description=message,
            )
            alerts_raised = 1
        else:
            context.log.info(
                "Skipping alert (MYLIFE_TOKEN_WRITER!=1); would have alerted: %s",
                summary,
            )

    return {
        "checked": 1,
        "age_days": age_days,
        "issued_at": issued_at.isoformat(),
        "alerts_raised": alerts_raised,
        "threshold_days": threshold,
    }


google_token_health_job = define_asset_job(
    "google_token_health_job",
    selection=AssetSelection.assets(google_token_health, spotify_token_health),
)


# Daily check at 09:00 UTC so pre-expiry alerts fire promptly at the 165-day
# threshold (15 days before the 180-day mark), instead of waiting for the 1st
# of the month. Alertmanager repeats at most every 48h until rotated.
google_token_health_schedule = ScheduleDefinition(
    job=google_token_health_job,
    cron_schedule="0 9 * * *",
    name="google_token_health_schedule",
    description="Daily Google + Spotify OAuth token pre-expiry check.",
    default_status=DefaultScheduleStatus.RUNNING,
)
