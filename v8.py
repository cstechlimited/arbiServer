#!/usr/bin/env python3
"""
Betway GT League Bot – Feed & Strategy Monitor (No Auth / No Betting)
====================================================================
Fetches the public live feed, tracks GT League eSoccer matches once game
time >= 11 minutes over a 51-second real-time window, and prints a PASS/FAIL
status every loop iteration.
"""

import time
import logging
import threading
import sys
import argparse
import traceback
from typing import Dict, Optional, Any, Tuple, List

import requests

WAGER_AMOUNT: int = 102
WINDOW_SECONDS: int = 51
LOOP_INTERVAL: float = 1.0
ONE_TIME: bool = False

LIVE_URL: str = "https://feeds-roa2.betwayafrica.com/br/_apis/sport/v1/BetBook/LiveInPlay/"

HEADERS: Dict[str, str] = {
    "User-Agent": "Mozilla/5.0",
    "Accept": "application/json",
    "Origin": "https://www.betway.com.ng",
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
    stream=sys.stdout,
)
log = logging.getLogger("betway_feed_monitor")

latest_raw: Dict[str, Any] = {}
data_lock = threading.Lock()
shutdown_event = threading.Event()

seen_matches: set[int] = set()
window_state: Dict[int, Dict[str, Any]] = {}
window_lock = threading.Lock()


def get_score(game_state: Dict[str, Any]) -> Tuple[Optional[int], Optional[int]]:
    score_list = game_state.get("score")
    if isinstance(score_list, list) and len(score_list) >= 2:
        try:
            return int(score_list[0]), int(score_list[1])
        except (ValueError, TypeError):
            pass
    return None, None


def fetch_live_data() -> Dict[str, Any]:
    params = {
        "countryCode": "NG",
        "sportId": "soccer",
        "Skip": 0,
        "Take": 10000,
        "cultureCode": "en-US",
        "isEsport": False,
        "boostedOnly": False,
        "marketTypes": [
            "[Win/Draw/Win]",
            "1X2 (1Up)",
            "1X2 (2Up)",
            "[Double Chance]",
        ],
    }
    resp = requests.get(LIVE_URL, params=params, headers=HEADERS, timeout=15)
    resp.raise_for_status()
    data = resp.json()
    if not isinstance(data, dict):
        raise ValueError("Feed response is not a JSON object")
    return data


def background_fetcher() -> None:
    while not shutdown_event.is_set():
        try:
            raw = fetch_live_data()
            with data_lock:
                latest_raw.clear()
                latest_raw.update(raw)
        except Exception as e:
            log.error("Fetcher error: %s", e)
        shutdown_event.wait(0.5)


def main() -> None:
    loop_count = 0
    log.info(
        "Feed monitor starting (no auth, no bet placement). Wager=%d NGN, Window=%ds, One-time=%s",
        WAGER_AMOUNT,
        WINDOW_SECONDS,
        ONE_TIME,
    )

    fetcher_thread = threading.Thread(target=background_fetcher, daemon=True)
    fetcher_thread.start()

    # Wait briefly for first payload so loop 1 can evaluate the feed
    deadline = time.time() + 10.0
    while time.time() < deadline and not shutdown_event.is_set():
        with data_lock:
            if latest_raw:
                break
        time.sleep(0.2)

    while not shutdown_event.is_set():
        loop_count += 1
        with data_lock:
            raw = dict(latest_raw)

        if not raw:
            print(f"[LOOP {loop_count}] FAIL | No feed data received yet", flush=True)
            time.sleep(LOOP_INTERVAL)
            continue

        events = raw.get("events", [])
        gt_events = [
            e for e in events
            if e.get("regionId") == "esoccer"
            and e.get("leagueId") == "gt-leagues"
            and e.get("isActive", False)
        ]

        current_ids = {ev["eventId"] for ev in gt_events if "eventId" in ev}
        with window_lock:
            for eid in list(window_state.keys()):
                if eid not in current_ids:
                    del window_state[eid]

        triggered_summaries: List[str] = []

        for event in gt_events:
            eid = event.get("eventId")
            if eid is None or eid in seen_matches:
                continue

            gs = event.get("gameStateTimeScore", {})
            elapsed_min = gs.get("time")
            if not isinstance(elapsed_min, (int, float)):
                continue

            home_score, away_score = get_score(gs)
            if home_score is None or away_score is None:
                continue

            match_name = f"{event.get('homeTeam', 'Home')} vs {event.get('awayTeam', 'Away')}"

            if elapsed_min >= 11:
                with window_lock:
                    state = window_state.get(eid)
                    if state is None:
                        window_state[eid] = {
                            "start_time": time.time(),
                            "goal_seen": False,
                            "baseline_home": home_score,
                            "baseline_away": away_score,
                        }
                        triggered_summaries.append(
                            f"{match_name} (id={eid}): window started at {elapsed_min:.2f}m ({home_score}-{away_score})"
                        )
                        continue

                    if not state["goal_seen"]:
                        if home_score != state["baseline_home"] or away_score != state["baseline_away"]:
                            state["goal_seen"] = True
                            triggered_summaries.append(
                                f"{match_name} (id={eid}): goal detected ({home_score}-{away_score})"
                            )

                    elapsed_real = time.time() - state["start_time"]
                    if elapsed_real >= WINDOW_SECONDS:
                        del window_state[eid]
                        seen_matches.add(eid)
                        if state["goal_seen"]:
                            if home_score > away_score:
                                pick = "home"
                            elif away_score > home_score:
                                pick = "away"
                            else:
                                pick = "draw"
                            msg = (
                                f"{match_name} (id={eid}): WINDOW EXPIRED WITH GOAL -> "
                                f"WOULD BET pick={pick} score={home_score}-{away_score} wager={WAGER_AMOUNT}"
                            )
                            triggered_summaries.append(msg)
                            if ONE_TIME:
                                print(f"[LOOP {loop_count}] PASS | {msg} (one-time stop)", flush=True)
                                shutdown_event.set()
                                break
                        else:
                            triggered_summaries.append(
                                f"{match_name} (id={eid}): window expired with NO goal"
                            )

        if shutdown_event.is_set():
            break

        detail_str = f" | {' ; '.join(triggered_summaries)}" if triggered_summaries else ""
        print(
            f"[LOOP {loop_count}] PASS | total_events={len(events)} gt_active={len(gt_events)} active_windows={len(window_state)}{detail_str}",
            flush=True,
        )
        time.sleep(LOOP_INTERVAL)

    log.info("Monitor stopped cleanly.")


def parse_overrides() -> None:
    global WAGER_AMOUNT, ONE_TIME
    parser = argparse.ArgumentParser(
        description="Betway GT League Feed & Window Monitor (No Auth)"
    )
    parser.add_argument("--wager", type=int, default=None, help="Stake amount in NGN")
    parser.add_argument("--username", type=str, default=None, help="Ignored (no auth)")
    parser.add_argument("--password", type=str, default=None, help="Ignored (no auth)")
    parser.add_argument("--one-time", action="store_true", default=False, help="Stop after first goal-in-window trigger")
    args, _ = parser.parse_known_args()

    if args.wager is not None:
        WAGER_AMOUNT = args.wager
    if args.one_time:
        ONE_TIME = True


if __name__ == "__main__":
    parse_overrides()
    try:
        main()
    except KeyboardInterrupt:
        log.info("Stopped by user.")
    except Exception:
        log.critical("Fatal error:\n%s", traceback.format_exc())
