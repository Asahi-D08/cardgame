#!/usr/bin/env python3
"""Build the expanded 786-character roster.json and crisp rarity-tinted chibi placeholders."""

from __future__ import annotations

import json
from pathlib import Path
import sys

from PIL import Image, ImageDraw

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from roster_data.ur_ssr import NEW_UR, NEW_SSR  # noqa: E402
from roster_data.sr import NEW_SR  # noqa: E402
from roster_data.r import NEW_R  # noqa: E402
from roster_data.n import NEW_N  # noqa: E402

ACG_ROOT = SCRIPT_DIR.parent
DATA_DIR = ACG_ROOT / "data"
ASSETS_DIR = ACG_ROOT / "assets"
SPRITES_DIR = ASSETS_DIR / "sprites"
ROSTER_PATH = DATA_DIR / "roster.json"
ORIGINAL_48_BACKUP = DATA_DIR / "roster_original_48.json"
BASE_DOLL_PATH = ASSETS_DIR / "base_doll.png"

PROMPT_PREFIX = (
    "chibi big-head anime character sprite, front facing standing pose, "
    "cute 2-head proportion, crisp pixel art, "
)

EXISTING_48_RARITY = {
    # UR (17)
    "saber": "UR", "kurisu": "UR", "miku": "UR", "rei": "UR", "okabe": "UR",
    "nagisa": "UR", "kazusa": "UR", "setsuna": "UR", "shiki": "UR", "arcueid": "UR",
    "aoko": "UR", "shiroha": "UR", "yuki": "UR", "rika": "UR", "asuka": "UR",
    "madoka": "UR", "frieren": "UR",
    # SSR (13)
    "rin_tohsaka": "SSR", "sakura_matou": "SSR", "misuzu": "SSR", "kanade": "SSR",
    "tomoyo": "SSR", "saya": "SSR", "kirigiri": "SSR", "rena": "SSR", "rem": "SSR",
    "mikoto": "SSR", "bocchi": "SSR", "mai": "SSR", "yukino": "SSR",
    # SR (7)
    "illya": "SR", "kyou": "SR", "rin_natsume": "SR", "ayu": "SR", "mayuri": "SR",
    "murasame": "SR", "chitanda": "SR",
    # R (5)
    "mashiro": "R", "kotori": "R", "nene": "R", "mako": "R", "nanami": "R",
    # N (6)
    "youhei": "N", "yuri": "N", "suzuha": "N", "faris": "N", "meguru": "N",
    "yoshino": "N",
}

RARITY_BANDS = {
    "UR": (185, 160),
    "SSR": (159, 140),
    "SR": (139, 120),
    "R": (119, 100),
    "N": (99, 60),
}

# Easter-egg / birthday custom serial numbers (swapped cleanly so 1..N stays unique)
CUSTOM_SERIALS = {
    "shinku": 721,  # 二阶堂真红 生日 7月21日 (#0721)
}

DEFAULT_N_TRAITS = {
    "key": [("催泪", 3), ("日常", 2), ("羁绊", 3)],
    "typemoon": [("魔术", 3), ("神秘", 2), ("型月", 3)],
    "yuzusoft": [("废萌", 3), ("校园", 2), ("纯爱", 3)],
    "classic_gal": [("经典", 3), ("支线", 2), ("人气", 2)],
    "anime": [("经典", 3), ("配角", 2), ("人气", 2)],
}

PLACEHOLDER_TINTS = {
    "UR": ((255, 118, 185), (195, 72, 140), (89, 216, 255)),
    "SSR": ((248, 198, 72), (196, 138, 28), (255, 240, 168)),
    "SR": ((168, 104, 232), (112, 60, 178), (218, 182, 255)),
    "R": ((96, 152, 240), (54, 98, 186), (176, 214, 255)),
    "N": ((148, 160, 178), (96, 108, 126), (212, 220, 232)),
}

# Crisp 5x7 pixel "?" glyph
QUESTION_MARK_5X7 = [
    ".###.",
    "#...#",
    "....#",
    "..##.",
    "..#..",
    ".....",
    "..#..",
]


def generate_placeholder_sprites(
    base_doll_path: Path = BASE_DOLL_PATH,
    sprites_dir: Path = SPRITES_DIR,
) -> list[Path]:
    """Create 32x32 RGBA rarity-tinted chibi placeholder sprites from base_doll.png."""
    sprites_dir.mkdir(parents=True, exist_ok=True)
    with Image.open(base_doll_path) as src:
        base = src.convert("RGBA")

    out_paths: list[Path] = []
    for rarity, (shirt_hi, shirt_lo, badge_col) in PLACEHOLDER_TINTS.items():
        img = base.copy()
        px = img.load()
        w, h = img.size
        # Recolor the neutral white/grey shirt pixels (rows 22..26) to the rarity tint
        for y in range(21, min(28, h)):
            for x in range(w):
                r, g, b, a = px[x, y]
                if a == 0:
                    continue
                # Detect neutral white/light-grey shirt vs dark outline / skin
                is_neutral = abs(r - g) <= 18 and abs(g - b) <= 26
                lum = (r + g + b) / 3
                if is_neutral and lum >= 165:
                    px[x, y] = (*shirt_hi, a)
                elif is_neutral and 115 <= lum < 165:
                    px[x, y] = (*shirt_lo, a)

        # Draw a crisp 5x7 pixel "?" with 1px dark outline centered above the chibi head (y=2..8)
        qx, qy = 13, 2
        draw = ImageDraw.Draw(img)
        outline_col = (44, 34, 52, 255)
        for dy, row in enumerate(QUESTION_MARK_5X7):
            for dx, ch in enumerate(row):
                if ch == "#":
                    for ox, oy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                        nx, ny = qx + dx + ox, qy + dy + oy
                        if 0 <= nx < w and 0 <= ny < h and px[nx, ny][3] == 0:
                            draw.point((nx, ny), fill=outline_col)
        for dy, row in enumerate(QUESTION_MARK_5X7):
            for dx, ch in enumerate(row):
                if ch == "#":
                    draw.point((qx + dx, qy + dy), fill=(*badge_col, 255))

        out_path = sprites_dir / f"_placeholder_{rarity}.png"
        img.save(out_path, format="PNG")
        out_paths.append(out_path)
    return out_paths


def _build_entry_from_full(row: tuple, rarity: str) -> dict:
    cid, name, en_name, work, year, faction, scene, traits, quote, bio, prompt_body = row
    return {
        "id": cid,
        "serial": 0,
        "name": name,
        "enName": en_name,
        "work": work,
        "year": int(year),
        "faction": faction,
        "rarity": rarity,
        "score": RARITY_BANDS[rarity][0],
        "scene": scene,
        "traits": [{"label": lbl, "tier": int(t)} for lbl, t in traits],
        "quote": quote,
        "bio": bio,
        "prompt": PROMPT_PREFIX + prompt_body.strip(),
    }


def _build_entry_from_compact_n(row: tuple) -> dict:
    cid, name, en_name, work, year, faction, scene, quote, prompt_body = row
    traits = DEFAULT_N_TRAITS.get(faction, DEFAULT_N_TRAITS["anime"])
    return {
        "id": cid,
        "serial": 0,
        "name": name,
        "enName": en_name,
        "work": work,
        "year": int(year),
        "faction": faction,
        "rarity": "N",
        "score": 80,
        "scene": scene,
        "traits": [{"label": lbl, "tier": int(t)} for lbl, t in traits],
        "quote": quote,
        "bio": f"出自《{work}》（{year}）的经典人气角色 {name}。",
        "prompt": PROMPT_PREFIX + prompt_body.strip(),
    }


def _assign_band_scores(entries: list[dict], rarity: str) -> None:
    high, low = RARITY_BANDS[rarity]
    n = len(entries)
    if n <= 1:
        for e in entries:
            e["score"] = high
        return
    span = high - low
    for idx, entry in enumerate(entries):
        entry["score"] = int(round(high - (span * idx) / (n - 1)))


def sync_placeholder_flags(
    roster_path: Path = ROSTER_PATH,
    sprites_dir: Path = SPRITES_DIR,
) -> tuple[int, int]:
    """Update placeholder flags in roster.json based on existing sprites/<id>.png files."""
    roster = json.loads(roster_path.read_text(encoding="utf-8"))
    real_count = 0
    placeholder_count = 0
    for entry in roster:
        has_sprite = (sprites_dir / f"{entry['id']}.png").is_file()
        if has_sprite:
            entry.pop("placeholder", None)
            real_count += 1
        else:
            entry["placeholder"] = True
            placeholder_count += 1
    roster_path.write_text(
        json.dumps(roster, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return real_count, placeholder_count


def build_roster() -> list[dict]:
    if not ORIGINAL_48_BACKUP.is_file():
        current = json.loads(ROSTER_PATH.read_text(encoding="utf-8"))
        if len(current) != 48:
            raise RuntimeError(
                f"Expected 48 entries in {ROSTER_PATH} for initial backup, found {len(current)}"
            )
        ORIGINAL_48_BACKUP.write_text(
            json.dumps(current, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    orig_48 = json.loads(ORIGINAL_48_BACKUP.read_text(encoding="utf-8"))
    by_rarity: dict[str, list[dict]] = {"UR": [], "SSR": [], "SR": [], "R": [], "N": []}

    for item in orig_48:
        cid = item["id"]
        if cid not in EXISTING_48_RARITY:
            raise KeyError(f"Original 48 character {cid!r} missing from EXISTING_48_RARITY")
        cloned = dict(item)
        cloned["rarity"] = EXISTING_48_RARITY[cid]
        by_rarity[cloned["rarity"]].append(cloned)

    for row in NEW_UR:
        by_rarity["UR"].append(_build_entry_from_full(row, "UR"))
    for row in NEW_SSR:
        by_rarity["SSR"].append(_build_entry_from_full(row, "SSR"))
    for row in NEW_SR:
        by_rarity["SR"].append(_build_entry_from_full(row, "SR"))
    for row in NEW_R:
        by_rarity["R"].append(_build_entry_from_full(row, "R"))
    for row in NEW_N:
        by_rarity["N"].append(_build_entry_from_compact_n(row))

    roster: list[dict] = []
    seen_ids: set[str] = set()
    for rarity in ("UR", "SSR", "SR", "R", "N"):
        group = by_rarity[rarity]
        _assign_band_scores(group, rarity)
        for entry in group:
            cid = entry["id"]
            if cid in seen_ids:
                raise ValueError(f"Duplicate character id: {cid}")
            seen_ids.add(cid)
            entry["serial"] = len(roster) + 1
            if (SPRITES_DIR / f"{cid}.png").is_file():
                entry.pop("placeholder", None)
            else:
                entry["placeholder"] = True
            roster.append(entry)

    # Apply custom serial swaps while preserving exact 1..N uniqueness & UR/rarity ordering
    by_id = {e["id"]: e for e in roster}
    by_serial = {e["serial"]: e for e in roster}
    for cid, target_serial in CUSTOM_SERIALS.items():
        if cid not in by_id:
            continue
        entry = by_id[cid]
        old_serial = entry["serial"]
        if old_serial == target_serial:
            continue
        other = by_serial.get(target_serial)
        entry["serial"] = target_serial
        by_serial[target_serial] = entry
        if other is not None:
            other["serial"] = old_serial
            by_serial[old_serial] = other

    ROSTER_PATH.write_text(
        json.dumps(roster, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return roster


def main() -> int:
    placeholders = generate_placeholder_sprites()
    roster = build_roster()
    counts = {r: sum(1 for c in roster if c["rarity"] == r) for r in ("UR", "SSR", "SR", "R", "N")}
    real = sum(1 for c in roster if not c.get("placeholder"))
    ph = sum(1 for c in roster if c.get("placeholder"))
    print(f"Generated {len(placeholders)} placeholder sprites in {SPRITES_DIR}")
    print(f"Wrote {len(roster)} characters to {ROSTER_PATH}")
    print(f"Rarity breakdown: {counts}")
    print(f"Sprites ready: {real} | Pending/Placeholder: {ph}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
