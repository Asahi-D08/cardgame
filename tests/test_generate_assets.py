import io
import json
from pathlib import Path
from unittest.mock import MagicMock

from PIL import Image
import pytest

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import generate_assets as ga


def _write_png(path: Path, w: int, h: int, mode: str = "RGBA", color=(80, 120, 200, 255)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fill = color if mode == "RGBA" else color[:3]
    img = Image.new(mode, (w, h), fill)
    img.save(path, format="PNG")


def _setup_fake_root(tmp_path: Path) -> Path:
    root = tmp_path / "acg-cards"
    (root / "data").mkdir(parents=True)
    roster = [
        {
            "id": "saber",
            "serial": 1,
            "enName": "Artoria Pendragon (Saber)",
            "work": "Fate/stay night",
            "prompt": "chibi big-head anime character sprite, front facing standing pose, cute 2-head proportion, crisp pixel art, golden blonde hair, emerald green eyes, royal blue knight dress",
        },
        {
            "id": "kurisu",
            "serial": 2,
            "enName": "Makise Kurisu",
            "work": "命运石之门",
            "prompt": "chibi big-head anime character sprite, front facing standing pose, cute 2-head proportion, crisp pixel art, chestnut auburn hair, violet eyes, open white lab coat",
        },
        {
            "id": "miku",
            "serial": 3,
            "enName": "Hatsune Miku",
            "work": "Vocaloid",
            "prompt": "chibi big-head anime character sprite, front facing standing pose, cute 2-head proportion, crisp pixel art, cyan-teal twintails, teal eyes, sleeveless shirt",
        },
    ]
    scenes = [
        {"id": "sakura_slope", "prompt": "sakura slope 96x64"},
        {"id": "dusk_classroom", "prompt": "dusk classroom 96x64"},
        {"id": "snow_street", "prompt": "snow street 96x64"},
    ]
    (root / "data" / "roster.json").write_text(json.dumps(roster), encoding="utf-8")
    (root / "data" / "scenes.json").write_text(json.dumps(scenes), encoding="utf-8")
    return root


def test_build_sprite_prompt_preserves_eye_color_and_formats_base_doll_instruction():
    entry = {
        "id": "saber",
        "enName": "Artoria Pendragon (Saber)",
        "work": "Fate/stay night",
        "prompt": (
            "chibi big-head anime character sprite, front facing standing pose, "
            "cute 2-head proportion, crisp pixel art, golden blonde hair in a braided bun, "
            "emerald green eyes, royal blue knight dress"
        ),
    }
    prompt = ga.build_sprite_prompt(entry)
    assert prompt.startswith(
        "Dress this exact bald pixel chibi base doll as Artoria Pendragon (Saber) (Fate/stay night): "
    )
    assert "emerald green eyes" in prompt
    assert "golden blonde hair in a braided bun" in prompt
    assert "royal blue knight dress" in prompt


def test_balance_and_dry_run_do_not_spend_generations(tmp_path: Path, capsys):
    root = _setup_fake_root(tmp_path)
    client = MagicMock()
    client.get_balance.return_value = {"subscription": {"generations": 1995, "total": 2000}}

    rc = ga.main(["--balance", "--dry-run"], client=client, acg_root=root)
    assert rc == 0
    client.get_balance.assert_called_once()
    client.generate_and_save.assert_not_called()
    client.edit_and_save.assert_not_called()

    out = capsys.readouterr().out
    assert "1995/2000" in out
    assert "DRY RUN GENERATION PLAN" in out
    assert "3 to generate" in out


def test_anchor_generates_32x32_rgba_and_256x256_preview(tmp_path: Path):
    root = _setup_fake_root(tmp_path)
    client = MagicMock()
    client.get_balance.return_value = {"subscription": {"generations": 1990, "total": 2000}}

    def fake_gen(output_path: Path, **kwargs):
        assert kwargs["width"] == 32
        assert kwargs["height"] == 32
        assert kwargs["no_background"] is True
        assert kwargs["seed"] == 77
        _write_png(output_path, 32, 32, "RGBA", (20, 40, 180, 128))
        return {"status": "completed"}

    client.generate_and_save.side_effect = fake_gen

    rc = ga.main(["--anchor", "--seed", "77"], client=client, acg_root=root)
    assert rc == 0

    anchor = root / "assets" / "style_anchor.png"
    preview = root / "assets" / "style_anchor_preview.png"
    assert anchor.is_file()
    assert preview.is_file()

    with Image.open(anchor) as im_a:
        assert im_a.size == (32, 32)
        assert im_a.mode == "RGBA"
    with Image.open(preview) as im_p:
        assert im_p.size == (256, 256)


def test_sprites_uses_base_doll_edit_and_save(tmp_path: Path):
    root = _setup_fake_root(tmp_path)
    base_doll = root / "assets" / "base_doll.png"
    _write_png(base_doll, 32, 32, "RGBA")
    # Pre-create saber to verify skip without --force
    _write_png(root / "assets" / "sprites" / "saber.png", 32, 32, "RGBA")

    client = MagicMock()
    client.get_balance.return_value = {"subscription": {"generations": 1980, "total": 2000}}
    recorded_calls = []

    def fake_edit(output_path: Path, **kwargs):
        recorded_calls.append((output_path.name, kwargs))
        _write_png(output_path, 32, 32, "RGBA")
        return {"status": "completed"}

    client.edit_and_save.side_effect = fake_edit

    rc = ga.main(["--sprites", "--workers", "2"], client=client, acg_root=root)
    assert rc == 0
    client.generate_and_save.assert_not_called()
    assert sorted(name for name, _ in recorded_calls) == ["kurisu.png", "miku.png"]
    for _, kwargs in recorded_calls:
        assert kwargs["image_path"] == base_doll
        assert kwargs["width"] == 32
        assert kwargs["height"] == 32
        assert kwargs["no_background"] is True
        assert kwargs["use_color_palette_correction"] is False
        assert "eyes" in kwargs["description"]

    sheet = root / "assets" / "contact_sheet_sprites.png"
    assert sheet.is_file()


def test_scenes_bootstraps_sakura_slope_before_remaining_scenes(tmp_path: Path):
    root = _setup_fake_root(tmp_path)
    client = MagicMock()
    client.get_balance.return_value = {"subscription": {"generations": 1960, "total": 2000}}
    call_order = []

    def fake_gen(output_path: Path, **kwargs):
        call_order.append((output_path.name, kwargs.get("style_image_path"), kwargs.get("copy_palette")))
        _write_png(output_path, 96, 64, "RGB")
        return {"status": "completed"}

    client.generate_and_save.side_effect = fake_gen

    rc = ga.main(["--scenes", "--workers", "2"], client=client, acg_root=root)
    assert rc == 0
    assert call_order[0] == ("sakura_slope.png", None, None)

    base_scene = root / "assets" / "scenes" / "sakura_slope.png"
    for name, style_path, copy_pal in call_order[1:]:
        assert name in ("dusk_classroom.png", "snow_street.png")
        assert style_path == base_scene
        assert copy_pal is False

    sheet = root / "assets" / "contact_sheet_scenes.png"
    assert sheet.is_file()


def test_only_flag_and_partial_failure_resilience(tmp_path: Path, capsys):
    root = _setup_fake_root(tmp_path)
    _write_png(root / "assets" / "base_doll.png", 32, 32, "RGBA")

    client = MagicMock()
    client.get_balance.return_value = {"subscription": {"generations": 1950, "total": 2000}}

    def fake_edit(output_path: Path, **kwargs):
        if output_path.name == "kurisu.png":
            raise RuntimeError("simulated upstream failure")
        _write_png(output_path, 32, 32, "RGBA")
        return {"status": "completed"}

    client.edit_and_save.side_effect = fake_edit

    rc = ga.main(["--only", "saber,kurisu", "--only", "miku", "--force"], client=client, acg_root=root)
    assert rc == 1
    assert (root / "assets" / "sprites" / "saber.png").is_file()
    assert (root / "assets" / "sprites" / "miku.png").is_file()
    assert not (root / "assets" / "sprites" / "kurisu.png").exists()

    captured = capsys.readouterr()
    assert "generated:" in captured.out and "2" in captured.out
    assert "failed:" in captured.out and "1" in captured.out
    assert "sprite:kurisu" in captured.err


def test_sprites_priority_order_and_quota_exhaustion_graceful_stop(tmp_path: Path, capsys):
    root = tmp_path / "acg-cards"
    (root / "data").mkdir(parents=True)
    roster = [
        {"id": "low_n", "serial": 3, "rarity": "N", "enName": "Low N", "work": "W", "prompt": "brown hair, brown eyes, white shirt and blue skirt"},
        {"id": "top_ur", "serial": 1, "rarity": "UR", "enName": "Top UR", "work": "W", "prompt": "gold hair, blue eyes, red dress and white cape"},
        {"id": "mid_ssr", "serial": 2, "rarity": "SSR", "enName": "Mid SSR", "work": "W", "prompt": "black hair, red eyes, blue jacket and black skirt"},
    ]
    (root / "data" / "roster.json").write_text(json.dumps(roster), encoding="utf-8")
    (root / "data" / "scenes.json").write_text("[]", encoding="utf-8")
    _write_png(root / "assets" / "base_doll.png", 32, 32, "RGBA")

    client = MagicMock()
    client.get_balance.return_value = {"subscription": {"generations": 0, "total": 2000}}
    seen_order = []

    def fake_edit(output_path: Path, **kwargs):
        seen_order.append(output_path.stem)
        if output_path.stem == "mid_ssr":
            raise RuntimeError("PixelLab API HTTP 402: Insufficient generations balance")
        _write_png(output_path, 32, 32, "RGBA")
        return {"status": "completed"}

    client.edit_and_save.side_effect = fake_edit

    rc = ga.main(["--sprites", "--workers", "1"], client=client, acg_root=root)
    assert rc == 0
    assert seen_order == ["top_ur", "mid_ssr"]
    assert (root / "assets" / "sprites" / "top_ur.png").is_file()
    assert not (root / "assets" / "sprites" / "low_n.png").exists()

    synced = json.loads((root / "data" / "roster.json").read_text(encoding="utf-8"))
    by_id = {c["id"]: c for c in synced}
    assert "placeholder" not in by_id["top_ur"]
    assert by_id["mid_ssr"]["placeholder"] is True
    assert by_id["low_n"]["placeholder"] is True
