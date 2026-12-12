#!/usr/bin/env python3
"""
nairabet.py — log in to Nairabet and dump all live + upcoming matches.

Examples
--------
    # simplest
    python nairabet.py --user 8109995000 --password 'yourpass'

    # safer (password not in shell history)
    export NAIRABET_PASSWORD='yourpass'
    python nairabet.py --user 8109995000 --password-env

    # filter + limit + dump
    python nairabet.py --user 8109995000 --password-env --sport 66 --limit 20 --json out.json

Install
-------
    pip install curl_cffi        # strongly recommended (Cloudflare / TLS fingerprint)
    # fallback: pip install requests
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any, Dict, List

# --------------------------------------------------------------------------- #
# HTTP backend
# --------------------------------------------------------------------------- #
try:
    from curl_cffi import requests as http          # type: ignore
    _BACKEND = "curl_cffi"
    def _new_session():
        return http.Session(impersonate="firefox")
except ImportError:
    try:
        import requests as http                     # type: ignore
        _BACKEND = "requests"
        def _new_session():
            return http.Session()
    except ImportError:
        sys.exit("Install one of:  pip install curl_cffi   (or: pip install requests)")


# --------------------------------------------------------------------------- #
# Constants
# --------------------------------------------------------------------------- #
LOGIN_URL = "https://nairabet.com/beapi/universe/1/auth/login"
WIDGET    = "https://sb2frontend-altenar2.biahosted.com/api/widget"

USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"

# eventCount values to try, highest first. We auto-fall back on HTTP 400.
EVENT_COUNT_CANDIDATES = (100, 50, 25, 10, 5)


# --------------------------------------------------------------------------- #
# Login
# --------------------------------------------------------------------------- #
def login(session, user: str, password: str, universe_id: int = 1,
          cf_clearance: str | None = None) -> Dict[str, Any]:
    body = json.dumps(
        {"password": password, "universeId": universe_id,
         "emailOrMobilePhone": user},
        separators=(",", ":"),
    )
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.5",
        "Content-Type": "application/json",
        "Origin": "https://nairabet.com",
        "Referer": "https://nairabet.com/?modal=login",
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-origin",
    }
    if cf_clearance:
        headers["Cookie"] = f"cf_clearance={cf_clearance}"

    r = session.post(LOGIN_URL, data=body.encode(), headers=headers, timeout=30)

    if r.status_code != 200:
        sys.exit(f"[!] Login failed HTTP {r.status_code}: {r.text[:300]}")
    try:
        data = r.json()
    except ValueError:
        sys.exit(f"[!] Login returned non-JSON: {r.text[:300]}")
    if "playerData" not in data:
        sys.exit(f"[!] Login rejected: {data}")

    pd = data["playerData"]
    print(f"[✓] Logged in: {pd.get('username')}  "
          f"balance={pd.get('totalBalance')} {pd.get('currencyCode')}  "
          f"partyId={pd.get('partyId')}")
    return pd


# --------------------------------------------------------------------------- #
# Widget fetcher (with eventCount probing + pagination)
# --------------------------------------------------------------------------- #
def _widget_params(sport_id: int, event_count: int | None = None,
                   page: int | None = None) -> Dict[str, Any]:
    p = {
        "culture": "en-GB", "timezoneOffset": -60, "integration": "nairabet",
        "deviceType": 1, "numFormat": "en-GB", "countryCode": "NG",
        "sportId": sport_id,
    }
    if event_count is not None:
        p["eventCount"] = event_count
    if page is not None:
        p["page"] = page
    return p


def _widget_headers() -> Dict[str, str]:
    return {
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
        "Origin": "https://nairabet.com",
        "Referer": "https://nairabet.com/",
    }


def _get_widget(session, path: str, params: Dict[str, Any]) -> Dict[str, Any]:
    r = session.get(f"{WIDGET}/{path}", params=params,
                    headers=_widget_headers(), timeout=30)
    if r.status_code != 200:
        raise _WidgetError(r.status_code, r.text[:300])
    try:
        return r.json()
    except ValueError:
        raise _WidgetError(r.status_code, f"non-JSON: {r.text[:300]}")


class _WidgetError(Exception):
    def __init__(self, code: int, body: str):
        super().__init__(f"HTTP {code}: {body}")
        self.code = code
        self.body = body


def _probe_event_count(session, sport_id: int) -> int:
    """
    Find the largest eventCount the server accepts (200 OK) for GetUpcoming.
    Returns the first candidate that works, or 5 as fallback.
    """
    for n in EVENT_COUNT_CANDIDATES:
        try:
            _get_widget(session, "GetUpcoming",
                        _widget_params(sport_id, event_count=n, page=1))
            print(f"[✓] Using eventCount={n} for GetUpcoming")
            return n
        except _WidgetError as e:
            if e.code == 400:
                print(f"[…] eventCount={n} rejected (400), trying smaller")
                continue
            raise
    print("[!] All eventCount candidates failed; falling back to 5")
    return 5


def get_live_overview(session, sport_id: int) -> Dict[str, Any]:
    try:
        return _get_widget(session, "GetLiveOverview",
                           _widget_params(sport_id))
    except _WidgetError as e:
        sys.exit(f"[!] GetLiveOverview {e}")


def get_all_upcoming(session, sport_id: int,
                     per_page: int | None = None,
                     max_pages: int = 100) -> Dict[str, Any]:
    """
    Fetch ALL upcoming events, paginating until the server returns no more
    or we hit pageCount.
    """
    if per_page is None:
        per_page = _probe_event_count(session, sport_id)

    merged: Dict[str, List[Dict[str, Any]]] = {
        "events": [], "markets": [], "odds": [],
        "sports": [], "champs": [], "competitors": [],
        "categories": [], "dates": [],
    }
    page = 1
    page_count = None

    while page <= max_pages:
        try:
            payload = _get_widget(
                session, "GetUpcoming",
                _widget_params(sport_id, event_count=per_page, page=page),
            )
        except _WidgetError as e:
            if e.code == 400 and page > 1:
                # ran out of pages — done
                break
            raise

        evs = payload.get("events") or []
        if page == 1:
            page_count = payload.get("pageCount")
            print(f"[→] GetUpcoming: pageCount={page_count} "
                  f"per_page={per_page}")

        if not evs:
            break

        for k in merged.keys():
            merged[k].extend(payload.get(k) or [])

        print(f"    page {page:>3}: +{len(evs):>3} events "
              f"(total {len(merged['events'])})")

        if page_count and page >= int(page_count):
            break
        page += 1

    return merged


# --------------------------------------------------------------------------- #
# Pretty printer
# --------------------------------------------------------------------------- #
def _print_section(title: str, payload: Dict[str, Any],
                   limit: int | None = None) -> None:
    events  = payload.get("events", [])
    markets = {m["id"]: m for m in payload.get("markets", [])}
    odds    = {o["id"]: o for o in payload.get("odds", [])}
    sports  = {s["id"]: s["name"] for s in payload.get("sports", [])}
    champs  = {c["id"]: c["name"] for c in payload.get("champs", [])}

    print(f"\n=== {title}: {len(events)} events ===")
    if not events:
        return

    shown = events[:limit] if limit else events
    for ev in shown:
        sport = sports.get(ev.get("sportId"), "?")
        champ = champs.get(ev.get("champId"), "?")
        print(f"\n• [{sport} | {champ}] {ev.get('name')}")
        print(f"  start={ev.get('startDate')}  id={ev.get('id')}")

        for mid in ev.get("marketIds", []):
            m = markets.get(mid)
            if not m:
                continue
            line = f" {m['sn']}" if m.get("sn") else ""
            prices = []
            for oid in m.get("oddIds", []):
                o = odds.get(oid)
                if o:
                    prices.append(f"{o['name']}={o['price']}")
            if prices:
                print(f"    {m['name']}{line}: " + " | ".join(prices))

    if limit and len(events) > limit:
        print(f"\n  ... ({len(events) - limit} more)")


def _print_live_sports(live_payload: Dict[str, Any]) -> None:
    live_sports = live_payload.get("liveSports") or []
    if not live_sports:
        return
    print("\n=== Live sports counts ===")
    for s in live_sports:
        print(f"  {s['name']:<15} {s['count']}")


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def _resolve_password(args) -> str:
    if args.password_env:
        pwd = os.getenv("NAIRABET_PASSWORD")
        if not pwd:
            sys.exit("[!] --password-env set but $NAIRABET_PASSWORD is empty")
        return pwd
    if args.password:
        return args.password
    # Allow env without flag too
    pwd = os.getenv("NAIRABET_PASSWORD")
    if pwd:
        return pwd
    sys.exit("[!] Provide --password or --password-env "
             "(with $NAIRABET_PASSWORD set)")


def main() -> None:
    ap = argparse.ArgumentParser(
        description="Nairabet live + upcoming match dump",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    ap.add_argument("--user", required=True, help="phone or email")
    ap.add_argument("--password", help="password (visible in shell history!)")
    ap.add_argument("--password-env", action="store_true",
                    help="read password from $NAIRABET_PASSWORD")
    ap.add_argument("--universe-id", type=int, default=1)
    ap.add_argument("--sport", type=int, default=0,
                    help="0=all, 66=football, 68=tennis, 67=basketball, "
                         "70=ice-hockey, 77=table-tennis")
    ap.add_argument("--cf-clearance", default=None,
                    help="cf_clearance cookie value "
                         "(or env $NAIRABET_CF_CLEARANCE)")
    ap.add_argument("--per-page", type=int, default=None,
                    help="events per upcoming page (auto-probed if omitted)")
    ap.add_argument("--json", metavar="FILE",
                    help="write raw live+upcoming payloads to this file")
    ap.add_argument("--limit", type=int, default=None,
                    help="limit events printed per section")
    args = ap.parse_args()

    print(f"[i] HTTP backend: {_BACKEND}")
    pwd = _resolve_password(args)
    cf  = args.cf_clearance or os.getenv("NAIRABET_CF_CLEARANCE")

    session = _new_session()

    # ---- login -----------------------------------------------------------
    login(session, args.user, pwd, args.universe_id, cf)

    # ---- live ------------------------------------------------------------
    print(f"\n[→] Fetching live overview (sport={args.sport}) ...")
    live = get_live_overview(session, args.sport)

    # ---- upcoming (paginated) -------------------------------------------
    print(f"[→] Fetching ALL upcoming events (sport={args.sport}) ...")
    upcoming = get_all_upcoming(session, args.sport, per_page=args.per_page)

    # ---- print -----------------------------------------------------------
    _print_section("LIVE", live, limit=args.limit)
    _print_live_sports(live)
    _print_section("UPCOMING", upcoming, limit=args.limit)

    # ---- optional dump ---------------------------------------------------
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump({"live": live, "upcoming": upcoming}, f, indent=2)
        print(f"\n[✓] Raw payloads written to {args.json}")

    print(f"\n[✓] Done. "
          f"live={len(live.get('events', []))} "
          f"upcoming={len(upcoming.get('events', []))} events.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
