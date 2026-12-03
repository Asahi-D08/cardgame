#!/usr/bin/env python3
"""Build a clean, secret-free static dist/ directory ready for Cloudflare Pages."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import sys

ACG_ROOT = Path(__file__).resolve().parents[1]
DIST_DIR = ACG_ROOT / "dist"

REQUIRED_ROOT_FILES = ("index.html", "styles.css", "_headers", "vercel.json")
REQUIRED_DATA_FILES = ("roster.json", "scenes.json", "packs.json")
FORBIDDEN_NAMES = {".env", ".env.local", "roster_original_48.json", "base_doll.png", "style_anchor.png"}


def build_dist(root: Path = ACG_ROOT, dist: Path = DIST_DIR) -> dict[str, int]:
    if dist.exists():
        shutil.rmtree(dist)
    dist.mkdir(parents=True, exist_ok=True)

    # 1. Root files
    for name in REQUIRED_ROOT_FILES:
        src = root / name
        if not src.is_file():
            raise FileNotFoundError(f"Missing required root file: {src}")
        shutil.copy2(src, dist / name)

    # 2. Frontend JS modules (src/)
    shutil.copytree(
        root / "src",
        dist / "src",
        ignore=shutil.ignore_patterns(".DS_Store", "*.map", "__pycache__"),
    )

    # 3. Runtime JSON data (exclude backup roster_original_48.json)
    dist_data = dist / "data"
    dist_data.mkdir(parents=True, exist_ok=True)
    for name in REQUIRED_DATA_FILES:
        src = root / "data" / name
        if not src.is_file():
            raise FileNotFoundError(f"Missing required data file: {src}")
        shutil.copy2(src, dist_data / name)

    # 4. Runtime assets only: sprites (referenced + placeholders), scenes, fonts
    roster = json.loads((root / "data" / "roster.json").read_text(encoding="utf-8"))
    scenes = json.loads((root / "data" / "scenes.json").read_text(encoding="utf-8"))

    dist_sprites = dist / "assets" / "sprites"
    dist_sprites.mkdir(parents=True, exist_ok=True)
    sprite_count = 0
    for ch in roster:
        sp = root / "assets" / "sprites" / f"{ch['id']}.png"
        if not sp.is_file():
            raise FileNotFoundError(f"Missing sprite for {ch['id']}: {sp}")
        shutil.copy2(sp, dist_sprites / sp.name)
        sprite_count += 1
    for ph in sorted((root / "assets" / "sprites").glob("_placeholder_*.png")):
        shutil.copy2(ph, dist_sprites / ph.name)

    dist_scenes = dist / "assets" / "scenes"
    dist_scenes.mkdir(parents=True, exist_ok=True)
    scene_count = 0
    for sc in scenes:
        sp = root / "assets" / "scenes" / f"{sc['id']}.png"
        if not sp.is_file():
            raise FileNotFoundError(f"Missing scene for {sc['id']}: {sp}")
        shutil.copy2(sp, dist_scenes / sp.name)
        scene_count += 1

    src_fonts = root / "assets" / "fonts"
    font_count = 0
    if src_fonts.is_dir():
        shutil.copytree(src_fonts, dist / "assets" / "fonts", ignore=shutil.ignore_patterns(".DS_Store"))
        font_count = sum(1 for p in (dist / "assets" / "fonts").rglob("*") if p.is_file())

    # 5. Security & cleanliness audit on dist/
    total_files = 0
    total_bytes = 0
    for p in dist.rglob("*"):
        if not p.is_file():
            continue
        total_files += 1
        total_bytes += p.stat().st_size
        if p.name in FORBIDDEN_NAMES or p.name.startswith(".env") or p.name.startswith("contact_sheet"):
            raise RuntimeError(f"Forbidden dev/secret file leaked into dist: {p}")
        if p.suffix in {".html", ".css", ".js", ".json"} or p.name == "_headers":
            text = p.read_text(encoding="utf-8")
            if "PIXELLAB_API_KEY" in text:
                raise RuntimeError(f"Secret reference leaked into dist: {p}")
            if "fonts.googleapis.com" in text or "fonts.gstatic.com" in text:
                raise RuntimeError(f"External Google Fonts link still present in dist: {p}")

    return {
        "files": total_files,
        "bytes": total_bytes,
        "sprites": sprite_count,
        "scenes": scene_count,
        "fonts": font_count,
    }


def main() -> int:
    stats = build_dist()
    mb = stats["bytes"] / (1024 * 1024)
    print(
        f"Built clean Cloudflare Pages dist/ -> {DIST_DIR}\n"
        f"  files:   {stats['files']}\n"
        f"  size:    {mb:.2f} MB ({stats['bytes']:,} bytes)\n"
        f"  sprites: {stats['sprites']} (+ 5 placeholders)\n"
        f"  scenes:  {stats['scenes']}\n"
        f"  fonts:   {stats['fonts']}\n"
        f"  audit:   PASS (0 secrets, 0 dev files, 0 Google Fonts external links)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
