"""Team logos and player headshots for the dashboard (Mitch, 1 Dec 2026).

Run daily. It only downloads what is missing:
  img/teams/<ABBR>.svg          30 team logos from NBA's CDN (fetched once).
  img/players/<espn_id>.png     96px square headshots from ESPN's image CDN.
  img/players/index.json        {"players": {name: espn_id}, "miss": {name: "YYYY-MM-DD"}}

Players come from data.json (picks, leans, box scores) and combos.json. Names are matched to ESPN ids
through the two teams' ESPN rosters. A player with no match or no ESPN headshot goes in "miss" and is
retried after 7 days. Public CDNs, no key, no cost. Display only: nothing here touches the pipeline.

Usage: python scripts/fetch_images.py [--repo PATH]
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
import unicodedata
import urllib.request
from datetime import date, timedelta
from pathlib import Path

UA = {"User-Agent": "dashboard-images/1.0"}
NBA_ID = {
    "ATL": 1610612737, "BOS": 1610612738, "BKN": 1610612751, "CHA": 1610612766, "CHI": 1610612741,
    "CLE": 1610612739, "DAL": 1610612742, "DEN": 1610612743, "DET": 1610612765, "GSW": 1610612744,
    "HOU": 1610612745, "IND": 1610612754, "LAC": 1610612746, "LAL": 1610612747, "MEM": 1610612763,
    "MIA": 1610612748, "MIL": 1610612749, "MIN": 1610612750, "NOP": 1610612740, "NYK": 1610612752,
    "OKC": 1610612760, "ORL": 1610612753, "PHI": 1610612755, "PHX": 1610612756, "POR": 1610612757,
    "SAC": 1610612758, "SAS": 1610612759, "TOR": 1610612761, "UTA": 1610612762, "WAS": 1610612764,
}
ESPN_ABBR = {"GSW": "gs", "NOP": "no", "NYK": "ny", "SAS": "sa", "UTA": "utah", "WAS": "wsh"}
LOGO = "https://cdn.nba.com/logos/nba/{}/global/L/logo.svg"
ROSTER = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/{}/roster"
HEAD = "https://a.espncdn.com/combiner/i?img=/i/headshots/nba/players/full/{}.png&w=96&h=96&scale=crop"
RETRY_DAYS = 7


def get(url: str, tries: int = 3) -> bytes | None:
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=20) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
        except Exception:
            pass
        time.sleep(1 + i)
    return None


def norm(n: str) -> str:
    n = unicodedata.normalize("NFKD", n).encode("ascii", "ignore").decode().lower()
    n = re.sub(r"[.'’-]", "", n)
    n = re.sub(r"\b(jr|sr|ii|iii|iv)\b", "", n)
    return re.sub(r"\s+", " ", n).strip()


def wanted(repo: Path) -> dict[str, set[str]]:
    """team abbr -> player names on tonight's slate."""
    out: dict[str, set[str]] = {}
    try:
        d = json.loads((repo / "data.json").read_text(encoding="utf-8"))
    except Exception:
        return out
    for g in d.get("games") or []:
        teams = str(g.get("id", "")).split("@")
        for b in (g.get("picks") or []) + (g.get("leans") or []):
            if b.get("p") and b.get("t"):
                out.setdefault(b["t"], set()).add(b["p"])
        for name in (g.get("box5") or {}):
            for t in teams:            # box5 has no team; matched against both rosters below
                out.setdefault(t, set()).add(name)
    try:
        c = json.loads((repo / "combos.json").read_text(encoding="utf-8"))
        tickets = list((c.get("sgm") or {}).values()) + [c.get("xgame") or {}] + list(c.get("recent") or [])
        for t in tickets:
            for leg in t.get("legs") or []:
                tm = leg.get("t") or ""
                gm = str(leg.get("game") or t.get("game") or "").split("@")
                for x in ([tm] if tm else gm):
                    if x and leg.get("p"):
                        out.setdefault(x, set()).add(leg["p"])
    except Exception:
        pass
    return {t: v for t, v in out.items() if t in NBA_ID}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=str(Path(__file__).resolve().parents[1]))
    repo = Path(ap.parse_args().repo)
    tdir, pdir = repo / "img" / "teams", repo / "img" / "players"
    tdir.mkdir(parents=True, exist_ok=True)
    pdir.mkdir(parents=True, exist_ok=True)

    logos = 0
    for ab, tid in NBA_ID.items():
        f = tdir / f"{ab}.svg"
        if f.exists():
            continue
        b = get(LOGO.format(tid))
        if b and b.lstrip().startswith(b"<"):
            f.write_bytes(b)
            logos += 1

    ip = pdir / "index.json"
    try:
        idx = json.loads(ip.read_text(encoding="utf-8"))
    except Exception:
        idx = {}
    have: dict = dict(idx.get("players") or {})   # copies: idx must stay as read so the change check works
    miss: dict = dict(idx.get("miss") or {})
    today = date.today()
    cutoff = (today - timedelta(days=RETRY_DAYS)).isoformat()

    want = wanted(repo)
    names = {n for v in want.values() for n in v}
    todo = {n for n in names if n not in have and not (n in miss and miss[n] > cutoff)}
    got = 0
    if todo:
        for team in sorted(want):
            need = [n for n in want[team] if n in todo]
            if not need:
                continue
            raw = get(ROSTER.format(ESPN_ABBR.get(team, team.lower())))
            try:
                ath = json.loads(raw)["athletes"] if raw else []
            except Exception:
                ath = []
            by = {}
            for a in ath:
                by.setdefault(norm(a.get("displayName", "")), a)
            for n in need:
                a = by.get(norm(n))
                if not a:
                    continue
                pid = str(a["id"])
                f = pdir / f"{pid}.png"
                if not f.exists():
                    img = get(HEAD.format(pid))
                    if not img or img[:4] != b"\x89PNG":
                        continue
                    f.write_bytes(img)
                    got += 1
                have[n] = pid
                todo.discard(n)
                miss.pop(n, None)
        for n in todo:                    # not on either roster, or ESPN has no headshot yet
            if n not in have:
                miss[n] = today.isoformat()

    new = {"players": dict(sorted(have.items())), "miss": dict(sorted(miss.items()))}
    if new != idx:
        ip.write_text(json.dumps(new, indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    print(f"logos +{logos}, headshots +{got}, known {len(have)}, missing {len(miss)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
