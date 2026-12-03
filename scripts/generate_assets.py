#!/usr/bin/env python3
"""CLI for generating ACG pixel card sprites, scenes, style anchor, and contact sheets."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
import json
from pathlib import Path
import sys
import threading
from typing import Any

from PIL import Image, ImageDraw, ImageFont

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from pixellab_client import PixelLabClient, load_api_key  # noqa: E402

ACG_ROOT = SCRIPT_DIR.parent
DATA_DIR = ACG_ROOT / "data"
ASSETS_DIR = ACG_ROOT / "assets"
SPRITES_DIR = ASSETS_DIR / "sprites"
SCENES_DIR = ASSETS_DIR / "scenes"

ROSTER_PATH = DATA_DIR / "roster.json"
SCENES_PATH = DATA_DIR / "scenes.json"

BASE_DOLL_PATH = ASSETS_DIR / "base_doll.png"
ANCHOR_PATH = ASSETS_DIR / "style_anchor.png"
ANCHOR_PREVIEW_PATH = ASSETS_DIR / "style_anchor_preview.png"
SPRITES_SHEET_PATH = ASSETS_DIR / "contact_sheet_sprites.png"
SCENES_SHEET_PATH = ASSETS_DIR / "contact_sheet_scenes.png"

ANCHOR_CHARACTER_ID = "rin"
BASE_SCENE_ID = "sakura_slope"
EST_GENERATIONS_PER_IMAGE = 5
RARITY_PRIORITY = {"UR": 0, "SSR": 1, "SR": 2, "R": 3, "N": 4}
QUOTA_ERROR_MARKERS = (
    "http 402",
    "insufficient",
    "out of generations",
    "no generations",
    "quota",
    "balance",
    "payment required",
    "credit",
)

SCENE_STYLE_USAGE = (
    "Match the 16-bit anime visual novel pixel art density, crisp pixel "
    "clusters, and background diorama shading style, while using this "
    "scene's own setting, architecture, lighting, and color palette."
)

NEAREST = getattr(Image, "Resampling", Image).NEAREST


@dataclass
class RunStats:
    """Thread-safe counters and failure records for batch generation."""

    generated: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    placeholder: list[str] = field(default_factory=list)
    failed: list[tuple[str, str]] = field(default_factory=list)
    quota_exhausted: bool = False
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def record_generated(self, item_id: str) -> None:
        with self._lock:
            self.generated.append(item_id)

    def record_skipped(self, item_id: str) -> None:
        with self._lock:
            self.skipped.append(item_id)

    def record_placeholder(self, item_id: str) -> None:
        with self._lock:
            self.placeholder.append(item_id)

    def record_failed(self, item_id: str, reason: str) -> None:
        with self._lock:
            self.failed.append((item_id, reason))

    def mark_quota_exhausted(self) -> None:
        with self._lock:
            self.quota_exhausted = True


def is_quota_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return any(marker in msg for marker in QUOTA_ERROR_MARKERS)


def sort_sprites_by_priority(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Order sprites strictly from highest rarity (UR -> SSR -> SR -> R -> N) then serial."""
    return sorted(
        entries,
        key=lambda e: (
            RARITY_PRIORITY.get(str(e.get("rarity", "N")), 99),
            int(e.get("serial", 999999)),
        ),
    )


def sync_roster_placeholders(roster_path: Path, sprites_dir: Path) -> tuple[int, int]:
    """Update `placeholder` boolean on roster.json entries based on sprites/<id>.png existence."""
    if not roster_path.is_file():
        return 0, 0
    roster = json.loads(roster_path.read_text(encoding="utf-8"))
    real_count = 0
    ph_count = 0
    changed = False
    for entry in roster:
        has_sprite = (sprites_dir / f"{entry['id']}.png").is_file()
        if has_sprite:
            if "placeholder" in entry:
                entry.pop("placeholder", None)
                changed = True
            real_count += 1
        else:
            if entry.get("placeholder") is not True:
                entry["placeholder"] = True
                changed = True
            ph_count += 1
    if changed:
        roster_path.write_text(
            json.dumps(roster, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    return real_count, ph_count


_PRINT_LOCK = threading.Lock()


def _log(msg: str, *, stream: Any = None) -> None:
    target = stream if stream is not None else sys.stdout
    with _PRINT_LOCK:
        print(msg, file=target, flush=True)


def load_roster(path: Path = ROSTER_PATH) -> list[dict[str, Any]]:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def load_scenes(path: Path = SCENES_PATH) -> list[dict[str, Any]]:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def parse_only_ids(raw_only: list[str] | None) -> list[str]:
    if not raw_only:
        return []
    seen: set[str] = set()
    ordered: list[str] = []
    for chunk in raw_only:
        for token in chunk.split(","):
            cleaned = token.strip()
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                ordered.append(cleaned)
    return ordered


def format_balance(bal: dict[str, Any]) -> str:
    """Format PixelLab /v2/balance payload into a concise human-readable line."""
    parts: list[str] = []
    sub = bal.get("subscription")
    if isinstance(sub, dict):
        gen = sub.get("generations", sub.get("remaining"))
        total = sub.get("total", sub.get("limit", sub.get("max_generations")))
        if gen is not None and total is not None:
            parts.append(f"subscription generations: {gen}/{total}")
        elif gen is not None:
            parts.append(f"subscription generations: {gen}")
    elif "generations" in bal:
        total = bal.get("total", bal.get("max_generations"))
        if total is not None:
            parts.append(f"generations: {bal['generations']}/{total}")
        else:
            parts.append(f"generations: {bal['generations']}")

    if "credits" in bal:
        credits_val = bal["credits"]
        if isinstance(credits_val, dict):
            parts.append(f"credits: {json.dumps(credits_val, ensure_ascii=False)}")
        else:
            parts.append(f"credits: {credits_val}")

    if "usd" in bal:
        parts.append(f"usd: ${bal['usd']}")

    raw_json = json.dumps(bal, ensure_ascii=False)
    if not parts:
        return raw_json
    return f"{' | '.join(parts)} (raw: {raw_json})"


def build_anchor_prompt(roster: list[dict[str, Any]]) -> str:
    """Build an ultra-simple, strictly left-right symmetrical 32x32 front-facing chibi anchor."""
    _ = roster
    return (
        "minimalist ultra-simple 1.5-head chibi pixel art character sprite, "
        "strictly left-right symmetrical straight-on front-facing pose looking "
        "directly forward at the camera, simple flat 2-tone pixel color blocks "
        "with minimal detail and no clutter, oversized round head and tiny "
        "simple compact body, arms straight down at sides, feet together, "
        "simple unified cute face with two symmetrical tiny 1x2 dark pixel "
        "dot eyes, tiny pink pixel blush and no mouth, symmetrical long black "
        "twin-tails with matching black ribbons, simple red turtleneck top and "
        "simple dark pleated skirt, clean thin dark brown pixel outline, "
        "centered on 32x32 transparent canvas"
    )


def build_sprite_prompt(entry: dict[str, Any]) -> str:
    """Build edit-image-pro-flash prompt preserving verified hair, eye color, skin tone, accessories, and outfit."""
    raw = entry["prompt"]
    prefix = (
        "chibi big-head anime character sprite, front facing standing pose, "
        "cute 2-head proportion, crisp pixel art, "
    )
    traits = (raw[len(prefix) :] if raw.startswith(prefix) else raw).strip(" ,")
    return (
        f"Dress this exact bald pixel chibi base doll as {entry['enName']} ({entry['work']}): "
        "keep the exact same head shape, front-facing symmetrical standing pose, dark purple-brown "
        "outline, simple 1x2 vertical eyes, pink cheek blush, and compact body size identical to the "
        f"base doll; change hair, eye color, skin tone if needed, accessories, and outfit to: {traits}. "
        "Keep pixel art clean, crisp, and flat-shaded with transparent background."
    )


def build_safe_visual_sprite_prompt(entry: dict[str, Any]) -> str:
    """Fallback visual-only prompt without character/work names or body/skin wording to avoid safety-filter misfires."""
    raw = entry["prompt"]
    prefix = (
        "chibi big-head anime character sprite, front facing standing pose, "
        "cute 2-head proportion, crisp pixel art, "
    )
    traits = (raw[len(prefix) :] if raw.startswith(prefix) else raw).strip(" ,")
    return (
        "Dress this exact pixel chibi base doll as a cute fantasy anime character: "
        "keep the exact same head shape, front-facing symmetrical standing pose, dark purple-brown "
        "outline, simple 1x2 vertical eyes, pink cheek blush, and compact size identical to the "
        f"base doll; change hair, eye color, accessories, and outfit to: {traits}. "
        "Keep pixel art clean, crisp, and flat-shaded with transparent background."
    )


def _is_content_policy_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return "content policy" in msg or "'code': 5000" in msg or '"code": 5000' in msg


def _make_checkerboard(
    width: int,
    height: int,
    tile_size: int,
    color_a: tuple[int, int, int],
    color_b: tuple[int, int, int],
) -> Image.Image:
    board = Image.new("RGBA", (width, height), (*color_a, 255))
    draw = ImageDraw.Draw(board)
    for y in range(0, height, tile_size):
        row_idx = y // tile_size
        for x in range(0, width, tile_size):
            col_idx = x // tile_size
            if (row_idx + col_idx) % 2 == 1:
                draw.rectangle(
                    [x, y, min(x + tile_size, width) - 1, min(y + tile_size, height) - 1],
                    fill=(*color_b, 255),
                )
    return board


def render_anchor_preview(
    anchor_path: Path = ANCHOR_PATH,
    preview_path: Path = ANCHOR_PREVIEW_PATH,
    scale: int = 8,
) -> Path:
    """Create a 256x256 (8x NEAREST) preview over a subtle pixel-aligned checkerboard."""
    with Image.open(anchor_path) as src:
        rgba = src.convert("RGBA")
        w, h = rgba.size

    out_w, out_h = w * scale, h * scale
    upscaled = rgba.resize((out_w, out_h), resample=NEAREST)
    # 1 checker square = 1 native source pixel (8x8 at scale=8), neutral mid-light slate
    # so both dark 1px outlines and bright silver/white highlights have strong contrast.
    checker = _make_checkerboard(
        out_w,
        out_h,
        tile_size=scale,
        color_a=(190, 196, 208),
        color_b=(216, 221, 231),
    )
    composited = Image.alpha_composite(checker, upscaled)
    out_path = Path(preview_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    composited.save(out_path, format="PNG")
    return out_path


def _load_label_font(size: int = 12) -> ImageFont.ImageFont | ImageFont.FreeTypeFont:
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def build_contact_sheet_sprites(
    sprites_dir: Path = SPRITES_DIR,
    output_path: Path = SPRITES_SHEET_PATH,
    roster: list[dict[str, Any]] | None = None,
    scale: int = 4,
    cols: int = 8,
) -> Path | None:
    """Stitch existing 32x32 sprites at 4x NEAREST with readable ID labels on dark slate."""
    sprites_dir = Path(sprites_dir)
    if not sprites_dir.is_dir():
        return None

    by_stem = {
        p.stem: p
        for p in sorted(sprites_dir.glob("*.png"))
        if not p.stem.startswith("_placeholder")
    }
    if not by_stem:
        return None

    ordered_items: list[tuple[str, Path]] = []
    seen: set[str] = set()
    if roster:
        for entry in roster:
            cid = entry["id"]
            if cid in by_stem:
                ordered_items.append((cid, by_stem[cid]))
                seen.add(cid)
    for stem, path in sorted(by_stem.items()):
        if stem not in seen:
            ordered_items.append((stem, path))

    sprite_w, sprite_h = 32 * scale, 32 * scale
    pad = 12
    label_h = 22
    cell_w = sprite_w + 16
    cell_h = sprite_h + label_h + 16

    actual_cols = max(1, min(cols, len(ordered_items)))
    rows = (len(ordered_items) + actual_cols - 1) // actual_cols
    canvas_w = pad * 2 + actual_cols * cell_w + (actual_cols - 1) * pad
    canvas_h = pad * 2 + rows * cell_h + (rows - 1) * pad

    canvas = Image.new("RGBA", (canvas_w, canvas_h), (20, 24, 33, 255))
    draw = ImageDraw.Draw(canvas)
    font = _load_label_font(12)

    for idx, (cid, path) in enumerate(ordered_items):
        row = idx // actual_cols
        col = idx % actual_cols
        cx = pad + col * (cell_w + pad)
        cy = pad + row * (cell_h + pad)

        draw.rectangle(
            [cx, cy, cx + cell_w - 1, cy + cell_h - 1],
            fill=(30, 35, 48, 255),
            outline=(56, 65, 86, 255),
        )

        checker = _make_checkerboard(
            sprite_w,
            sprite_h,
            tile_size=max(4, scale * 2),
            color_a=(44, 50, 66),
            color_b=(56, 64, 82),
        )
        with Image.open(path) as img:
            upscaled = img.convert("RGBA").resize((sprite_w, sprite_h), resample=NEAREST)
        preview = Image.alpha_composite(checker, upscaled)
        canvas.paste(preview, (cx + 8, cy + 8))

        draw.text((cx + 8, cy + 12 + sprite_h), cid, fill=(226, 232, 240, 255), font=font)

    out_path = Path(output_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.convert("RGB").save(out_path, format="PNG")
    return out_path


def build_contact_sheet_scenes(
    scenes_dir: Path = SCENES_DIR,
    output_path: Path = SCENES_SHEET_PATH,
    scenes: list[dict[str, Any]] | None = None,
    scale: int = 3,
    cols: int = 2,
) -> Path | None:
    """Stitch existing 96x64 scenes at 3x NEAREST with readable ID labels on dark slate."""
    scenes_dir = Path(scenes_dir)
    if not scenes_dir.is_dir():
        return None

    by_stem = {p.stem: p for p in sorted(scenes_dir.glob("*.png"))}
    if not by_stem:
        return None

    ordered_items: list[tuple[str, Path]] = []
    seen: set[str] = set()
    if scenes:
        for entry in scenes:
            sid = entry["id"]
            if sid in by_stem:
                ordered_items.append((sid, by_stem[sid]))
                seen.add(sid)
    for stem, path in sorted(by_stem.items()):
        if stem not in seen:
            ordered_items.append((stem, path))

    scene_w, scene_h = 96 * scale, 64 * scale
    pad = 14
    label_h = 24
    cell_w = scene_w + 16
    cell_h = scene_h + label_h + 16

    actual_cols = max(1, min(cols, len(ordered_items)))
    rows = (len(ordered_items) + actual_cols - 1) // actual_cols
    canvas_w = pad * 2 + actual_cols * cell_w + (actual_cols - 1) * pad
    canvas_h = pad * 2 + rows * cell_h + (rows - 1) * pad

    canvas = Image.new("RGB", (canvas_w, canvas_h), (20, 24, 33))
    draw = ImageDraw.Draw(canvas)
    font = _load_label_font(13)

    for idx, (sid, path) in enumerate(ordered_items):
        row = idx // actual_cols
        col = idx % actual_cols
        cx = pad + col * (cell_w + pad)
        cy = pad + row * (cell_h + pad)

        draw.rectangle(
            [cx, cy, cx + cell_w - 1, cy + cell_h - 1],
            fill=(30, 35, 48),
            outline=(56, 65, 86),
        )

        with Image.open(path) as img:
            upscaled = img.convert("RGB").resize((scene_w, scene_h), resample=NEAREST)
        canvas.paste(upscaled, (cx + 8, cy + 8))
        draw.text((cx + 8, cy + 12 + scene_h), sid, fill=(226, 232, 240), font=font)

    out_path = Path(output_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, format="PNG")
    return out_path


def generate_anchor(
    client: PixelLabClient,
    roster: list[dict[str, Any]],
    stats: RunStats,
    *,
    anchor_path: Path = ANCHOR_PATH,
    preview_path: Path = ANCHOR_PREVIEW_PATH,
    force: bool = False,
    seed: int | None = None,
) -> None:
    """Generate 32x32 RGBA style_anchor.png and 256x256 style_anchor_preview.png."""
    should_overwrite = force or (seed is not None)
    if anchor_path.exists() and not should_overwrite:
        _log(f"[SKIP] anchor: {anchor_path} already exists (pass --force or --seed to regenerate)")
        if not preview_path.exists():
            render_anchor_preview(anchor_path, preview_path)
        stats.record_skipped("style_anchor")
        return

    prompt = build_anchor_prompt(roster)
    resolved_seed = int(seed) if seed is not None else 0
    _log(f"[GEN ] anchor -> {anchor_path} (32x32 RGBA, seed={resolved_seed})")
    try:
        client.generate_and_save(
            anchor_path,
            description=prompt,
            width=32,
            height=32,
            no_background=True,
            seed=resolved_seed,
        )
        render_anchor_preview(anchor_path, preview_path)
        stats.record_generated("style_anchor")
        _log(f"[DONE] anchor -> {anchor_path} (preview: {preview_path})")
    except Exception as exc:
        stats.record_failed("style_anchor", str(exc))
        _log(f"[FAIL] anchor: {exc}", stream=sys.stderr)


def _generate_one_sprite(
    client: PixelLabClient,
    entry: dict[str, Any],
    stats: RunStats,
    *,
    sprites_dir: Path,
    base_doll_path: Path,
    force: bool,
    seed: int | None,
    stop_event: threading.Event | None = None,
) -> None:
    cid = entry["id"]
    rarity = entry.get("rarity", "?")
    out_path = sprites_dir / f"{cid}.png"
    if out_path.exists() and not force:
        _log(f"[SKIP] sprite/{cid} ({rarity}): exists")
        stats.record_skipped(f"sprite:{cid}")
        return

    if stop_event is not None and stop_event.is_set():
        stats.record_placeholder(f"sprite:{cid}")
        return

    resolved_seed = int(seed) if seed is not None else 0
    _log(f"[GEN ] sprite/{cid} ({rarity}) -> {out_path.name} (seed={resolved_seed})")
    try:
        try:
            client.edit_and_save(
                out_path,
                image_path=base_doll_path,
                description=build_sprite_prompt(entry),
                width=32,
                height=32,
                no_background=True,
                use_color_palette_correction=False,
                seed=resolved_seed,
                poll_interval=2.0,
            )
        except Exception as first_exc:
            if not _is_content_policy_error(first_exc):
                raise
            _log(f"[RETRY] sprite/{cid} ({rarity}): safety filter misfire, retrying with visual-only prompt")
            client.edit_and_save(
                out_path,
                image_path=base_doll_path,
                description=build_safe_visual_sprite_prompt(entry),
                width=32,
                height=32,
                no_background=True,
                use_color_palette_correction=False,
                seed=resolved_seed,
                poll_interval=2.0,
            )
        stats.record_generated(f"sprite:{cid}")
        _log(f"[DONE] sprite/{cid} ({rarity})")
    except Exception as exc:
        if is_quota_error(exc):
            if stop_event is not None and not stop_event.is_set():
                stop_event.set()
                _log(
                    f"[QUOTA] PixelLab quota reached on sprite/{cid} ({rarity}): {exc}. "
                    "Switching remaining sprites to placeholders.",
                )
            stats.mark_quota_exhausted()
            stats.record_placeholder(f"sprite:{cid}")
        else:
            stats.record_failed(f"sprite:{cid}", str(exc))
            _log(f"[FAIL] sprite/{cid} ({rarity}): {exc}", stream=sys.stderr)


def generate_sprites_batch(
    client: PixelLabClient,
    entries: list[dict[str, Any]],
    stats: RunStats,
    *,
    sprites_dir: Path = SPRITES_DIR,
    base_doll_path: Path = BASE_DOLL_PATH,
    force: bool = False,
    seed: int | None = None,
    workers: int = 4,
) -> None:
    """Generate target 32x32 RGBA character sprites in rarity priority order (UR -> N)."""
    if not entries:
        return

    ordered = sort_sprites_by_priority(entries)
    to_generate: list[dict[str, Any]] = []
    for e in ordered:
        if not force and (sprites_dir / f"{e['id']}.png").exists():
            stats.record_skipped(f"sprite:{e['id']}")
        else:
            to_generate.append(e)

    if stats.skipped:
        _log(f"[SKIP] {len(stats.skipped)} existing sprite(s) skipped")

    if not to_generate:
        return

    if not base_doll_path.is_file():
        reason = f"Missing base doll {base_doll_path}"
        _log(f"[FAIL] sprites batch: {reason}", stream=sys.stderr)
        for e in to_generate:
            stats.record_failed(f"sprite:{e['id']}", reason)
        return

    stop_event = threading.Event()
    max_workers = max(1, min(int(workers), len(to_generate)))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = [
            pool.submit(
                _generate_one_sprite,
                client,
                entry,
                stats,
                sprites_dir=sprites_dir,
                base_doll_path=base_doll_path,
                force=True,
                seed=seed,
                stop_event=stop_event,
            )
            for entry in to_generate
        ]
        for fut in as_completed(futures):
            fut.result()


def _generate_one_scene(
    client: PixelLabClient,
    entry: dict[str, Any],
    stats: RunStats,
    *,
    scenes_dir: Path,
    style_scene_path: Path | None,
    force: bool,
    seed: int | None,
) -> bool:
    sid = entry["id"]
    out_path = scenes_dir / f"{sid}.png"
    if out_path.exists() and not force:
        _log(f"[SKIP] scene/{sid}: exists")
        stats.record_skipped(f"scene:{sid}")
        return True

    resolved_seed = int(seed) if seed is not None else 0
    _log(f"[GEN ] scene/{sid} -> {out_path.name} (seed={resolved_seed})")
    kwargs: dict[str, Any] = {
        "description": entry["prompt"],
        "width": 96,
        "height": 64,
        "no_background": False,
        "seed": resolved_seed,
    }
    if style_scene_path is not None:
        kwargs["style_image_path"] = style_scene_path
        kwargs["style_usage"] = SCENE_STYLE_USAGE
        kwargs["copy_palette"] = False

    try:
        client.generate_and_save(out_path, **kwargs)
        stats.record_generated(f"scene:{sid}")
        _log(f"[DONE] scene/{sid}")
        return True
    except Exception as exc:
        stats.record_failed(f"scene:{sid}", str(exc))
        _log(f"[FAIL] scene/{sid}: {exc}", stream=sys.stderr)
        return False


def generate_scenes_batch(
    client: PixelLabClient,
    target_scenes: list[dict[str, Any]],
    all_scenes: list[dict[str, Any]],
    stats: RunStats,
    *,
    scenes_dir: Path = SCENES_DIR,
    force: bool = False,
    seed: int | None = None,
    workers: int = 4,
) -> None:
    """Generate 96x64 scenes; bootstrap sakura_slope first as style_image for remaining scenes."""
    if not target_scenes:
        return

    base_scene_entry = next(
        (s for s in all_scenes if s["id"] == BASE_SCENE_ID),
        all_scenes[0] if all_scenes else None,
    )
    base_id = base_scene_entry["id"] if base_scene_entry else BASE_SCENE_ID
    base_path = scenes_dir / f"{base_id}.png"

    base_in_targets = next((s for s in target_scenes if s["id"] == base_id), None)
    dependent_targets = [s for s in target_scenes if s["id"] != base_id]
    dependent_needing_gen = [
        s for s in dependent_targets if force or not (scenes_dir / f"{s['id']}.png").exists()
    ]

    # Step 1: Ensure base scene (sakura_slope.png) is handled/bootstrapped first.
    if base_in_targets is not None:
        _generate_one_scene(
            client,
            base_in_targets,
            stats,
            scenes_dir=scenes_dir,
            style_scene_path=None,
            force=force,
            seed=seed,
        )
    elif dependent_needing_gen and not base_path.is_file() and base_scene_entry is not None:
        _log(f"[BOOT] Generating base scene reference {base_id}.png first...")
        _generate_one_scene(
            client,
            base_scene_entry,
            stats,
            scenes_dir=scenes_dir,
            style_scene_path=None,
            force=False,
            seed=seed,
        )

    if not dependent_targets:
        return

    for s in dependent_targets:
        if not force and (scenes_dir / f"{s['id']}.png").exists():
            _log(f"[SKIP] scene/{s['id']}: exists")
            stats.record_skipped(f"scene:{s['id']}")

    if not dependent_needing_gen:
        return

    if not base_path.is_file():
        reason = f"Missing base scene style reference {base_path}"
        _log(f"[FAIL] dependent scenes blocked: {reason}", stream=sys.stderr)
        for s in dependent_needing_gen:
            stats.record_failed(f"scene:{s['id']}", reason)
        return

    max_workers = max(1, min(int(workers), len(dependent_needing_gen)))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = [
            pool.submit(
                _generate_one_scene,
                client,
                entry,
                stats,
                scenes_dir=scenes_dir,
                style_scene_path=base_path,
                force=True,
                seed=seed,
            )
            for entry in dependent_needing_gen
        ]
        for fut in as_completed(futures):
            fut.result()


def print_dry_run_plan(
    *,
    plan_anchor: bool,
    target_sprites: list[dict[str, Any]],
    target_scenes: list[dict[str, Any]],
    all_scenes: list[dict[str, Any]],
    force: bool,
    seed: int | None,
    workers: int,
    anchor_path: Path = ANCHOR_PATH,
    base_doll_path: Path = BASE_DOLL_PATH,
    sprites_dir: Path = SPRITES_DIR,
    scenes_dir: Path = SCENES_DIR,
) -> None:
    """Print detailed generation plan and estimated PixelLab generations without spending quota."""
    anchor_will_gen = plan_anchor and (force or seed is not None or not anchor_path.exists())

    sprites_to_gen = [
        e["id"] for e in target_sprites if force or not (sprites_dir / f"{e['id']}.png").exists()
    ]
    sprites_skipped = len(target_sprites) - len(sprites_to_gen)

    scenes_to_gen = [
        s["id"] for s in target_scenes if force or not (scenes_dir / f"{s['id']}.png").exists()
    ]
    scenes_skipped = len(target_scenes) - len(scenes_to_gen)

    base_scene_entry = next(
        (s for s in all_scenes if s["id"] == BASE_SCENE_ID),
        all_scenes[0] if all_scenes else None,
    )
    base_id = base_scene_entry["id"] if base_scene_entry else BASE_SCENE_ID
    base_path = scenes_dir / f"{base_id}.png"
    bootstrap_base = (
        any(sid != base_id for sid in scenes_to_gen)
        and base_id not in scenes_to_gen
        and not base_path.exists()
    )

    total_images = (
        (1 if anchor_will_gen else 0)
        + len(sprites_to_gen)
        + len(scenes_to_gen)
        + (1 if bootstrap_base else 0)
    )
    est_generations = total_images * EST_GENERATIONS_PER_IMAGE

    _log("=== DRY RUN GENERATION PLAN ===")
    _log(f"Workers: {workers} | Force overwrite: {force} | Seed override: {seed}")
    if plan_anchor:
        state = "GENERATE" if anchor_will_gen else "SKIP (exists)"
        _log(f"- Style anchor ({anchor_path.name}, 32x32 RGBA + 256x256 preview): {state}")
    if target_sprites:
        _log(
            f"- Sprites (32x32 RGBA, edit base_doll={base_doll_path.name}, "
            f"use_color_palette_correction=False): "
            f"{len(sprites_to_gen)} to generate, {sprites_skipped} existing skipped "
            f"(target total: {len(target_sprites)})"
        )
        if sprites_to_gen:
            preview_ids = ", ".join(sprites_to_gen[:10])
            suffix = f" ... (+{len(sprites_to_gen) - 10} more)" if len(sprites_to_gen) > 10 else ""
            _log(f"  sprite IDs: {preview_ids}{suffix}")
    if target_scenes:
        extra_note = f" (+1 bootstrap {base_id}.png)" if bootstrap_base else ""
        _log(
            f"- Scenes (96x64 PNG, no_background=False, style_image={base_id}.png for remaining 9, "
            f"copy_palette=False): {len(scenes_to_gen)} to generate{extra_note}, "
            f"{scenes_skipped} existing skipped (target total: {len(target_scenes)})"
        )
        if scenes_to_gen:
            _log(f"  scene IDs: {', '.join(scenes_to_gen)}")
    _log(
        f"Estimated quota: {total_images} images (~{est_generations} PixelLab generations "
        f"@ ~{EST_GENERATIONS_PER_IMAGE} generations/Pro Flash image)"
    )


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Generate ACG pixel card sprites (32x32 RGBA) and scenes (96x64 PNG) via PixelLab v2."
    )
    parser.add_argument(
        "--balance",
        action="store_true",
        help="Print active PixelLab generations balance via client.get_balance().",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print exact generation plan & estimated generations without spending quota.",
    )
    parser.add_argument(
        "--anchor",
        action="store_true",
        help="Generate assets/style_anchor.png (32x32 RGBA) and 8x preview style_anchor_preview.png.",
    )
    parser.add_argument(
        "--sprites",
        action="store_true",
        help="Generate missing assets/sprites/<id>.png (32x32 RGBA) edited from base_doll.png.",
    )
    parser.add_argument(
        "--scenes",
        action="store_true",
        help="Generate missing assets/scenes/<id>.png (96x64 PNG) styled from sakura_slope.png.",
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="Run --sprites and --scenes, then build contact sheets.",
    )
    parser.add_argument(
        "--only",
        action="append",
        default=[],
        metavar="ID",
        help="Generate only specified sprite/scene ID(s); accepts comma-separated IDs or repeated flag.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Overwrite existing asset files.",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=None,
        help="Optional integer seed override (useful when retrying --anchor or --only).",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=4,
        help="Concurrency for ThreadPoolExecutor (default: 4).",
    )
    parser.add_argument(
        "--contact-sheet",
        action="store_true",
        help="Stitch existing sprites (4x NEAREST) and scenes (3x NEAREST) into contact sheets.",
    )
    return parser


def main(
    argv: list[str] | None = None,
    *,
    client: PixelLabClient | None = None,
    acg_root: Path = ACG_ROOT,
) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if args.workers < 1:
        parser.error("--workers must be >= 1")

    only_ids = parse_only_ids(args.only)

    has_any_action = any(
        (
            args.balance,
            args.dry_run,
            args.anchor,
            args.sprites,
            args.scenes,
            args.all,
            bool(only_ids),
            args.contact_sheet,
        )
    )
    if not has_any_action:
        parser.print_help()
        return 2

    data_dir = acg_root / "data"
    assets_dir = acg_root / "assets"
    sprites_dir = assets_dir / "sprites"
    scenes_dir = assets_dir / "scenes"
    base_doll_path = assets_dir / "base_doll.png"
    anchor_path = assets_dir / "style_anchor.png"
    preview_path = assets_dir / "style_anchor_preview.png"
    sprites_sheet_path = assets_dir / "contact_sheet_sprites.png"
    scenes_sheet_path = assets_dir / "contact_sheet_scenes.png"

    roster = load_roster(data_dir / "roster.json")
    scenes = load_scenes(data_dir / "scenes.json")

    roster_ids = {c["id"] for c in roster}
    scene_ids = {s["id"] for s in scenes}

    if only_ids:
        unknown = [oid for oid in only_ids if oid not in roster_ids and oid not in scene_ids]
        if unknown:
            _log(
                f"Error: unknown --only ID(s): {', '.join(unknown)}",
                stream=sys.stderr,
            )
            return 2

    run_sprites = bool(args.sprites or args.all)
    run_scenes = bool(args.scenes or args.all)
    run_anchor = bool(args.anchor)

    if only_ids and not (run_sprites or run_scenes):
        run_sprites = any(oid in roster_ids for oid in only_ids)
        run_scenes = any(oid in scene_ids for oid in only_ids)

    # Default --dry-run (when no specific generation mode was selected) previews full asset plan.
    if args.dry_run and not (run_anchor or run_sprites or run_scenes or only_ids):
        plan_anchor = False
        plan_sprites = roster
        plan_scenes = scenes
    else:
        plan_anchor = run_anchor
        only_set = set(only_ids)
        plan_sprites = (
            [c for c in roster if (not only_set or c["id"] in only_set)]
            if run_sprites
            else []
        )
        plan_scenes = (
            [s for s in scenes if (not only_set or s["id"] in only_set)]
            if run_scenes
            else []
        )

    needs_client = bool(
        args.balance
        or (not args.dry_run and (run_anchor or plan_sprites or plan_scenes))
    )
    active_client = client
    if needs_client and active_client is None:
        api_key = load_api_key(acg_root / ".env")
        active_client = PixelLabClient(api_key)

    if args.balance:
        assert active_client is not None
        bal = active_client.get_balance()
        _log(f"PixelLab Balance: {format_balance(bal)}")

    if args.dry_run:
        print_dry_run_plan(
            plan_anchor=plan_anchor,
            target_sprites=plan_sprites,
            target_scenes=plan_scenes,
            all_scenes=scenes,
            force=args.force,
            seed=args.seed,
            workers=args.workers,
            anchor_path=anchor_path,
            base_doll_path=base_doll_path,
            sprites_dir=sprites_dir,
            scenes_dir=scenes_dir,
        )
        if args.contact_sheet:
            _log("Dry-run: contact sheets skipped in --dry-run mode.")
        return 0

    did_generation_work = bool(run_anchor or plan_sprites or plan_scenes)
    stats = RunStats()

    if run_anchor:
        assert active_client is not None
        generate_anchor(
            active_client,
            roster,
            stats,
            anchor_path=anchor_path,
            preview_path=preview_path,
            force=args.force,
            seed=args.seed,
        )

    if plan_sprites:
        assert active_client is not None
        generate_sprites_batch(
            active_client,
            plan_sprites,
            stats,
            sprites_dir=sprites_dir,
            base_doll_path=base_doll_path,
            force=args.force,
            seed=args.seed,
            workers=args.workers,
        )
        real_cnt, ph_cnt = sync_roster_placeholders(data_dir / "roster.json", sprites_dir)
        _log(f"[SYNC] roster.json placeholder flags synced: {real_cnt} generated, {ph_cnt} placeholder")

    if plan_scenes:
        assert active_client is not None
        generate_scenes_batch(
            active_client,
            plan_scenes,
            scenes,
            stats,
            scenes_dir=scenes_dir,
            force=args.force,
            seed=args.seed,
            workers=args.workers,
        )

    build_sheets = bool(args.contact_sheet or args.all or plan_sprites or plan_scenes)
    if build_sheets:
        if args.contact_sheet or args.all or plan_sprites:
            sp_sheet = build_contact_sheet_sprites(
                sprites_dir=sprites_dir,
                output_path=sprites_sheet_path,
                roster=roster,
            )
            if sp_sheet is not None:
                _log(f"[SHEET] Sprites contact sheet -> {sp_sheet}")
        if args.contact_sheet or args.all or plan_scenes:
            sc_sheet = build_contact_sheet_scenes(
                scenes_dir=scenes_dir,
                output_path=scenes_sheet_path,
                scenes=scenes,
            )
            if sc_sheet is not None:
                _log(f"[SHEET] Scenes contact sheet -> {sc_sheet}")

    if did_generation_work:
        assert active_client is not None
        try:
            rem_balance_str = format_balance(active_client.get_balance())
        except Exception as exc:
            rem_balance_str = f"unavailable ({exc})"

        _log("=== GENERATION SUMMARY ===")
        _log(f"generated:   {len(stats.generated)}")
        _log(f"skipped:     {len(stats.skipped)}")
        _log(f"placeholder: {len(stats.placeholder)}")
        _log(f"failed:      {len(stats.failed)}")
        if stats.quota_exhausted:
            _log("note:        stopped gracefully on PixelLab quota exhaustion; remaining entries use placeholders.")
        if stats.failed:
            for item_id, err in stats.failed:
                _log(f"  - {item_id}: {err}", stream=sys.stderr)
        _log(f"remaining balance: {rem_balance_str}")

    return 1 if stats.failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
