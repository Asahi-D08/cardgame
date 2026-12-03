import base64
import io
import json
import urllib.error
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from PIL import Image

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import pixellab_client as pc


def _make_png_bytes(w: int, h: int, mode: str = "RGBA") -> bytes:
    img = Image.new(mode, (w, h), (100, 150, 200, 255) if mode == "RGBA" else (100, 150, 200))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _mock_http_response(payload: bytes | dict, status: int = 200) -> MagicMock:
    raw = json.dumps(payload).encode("utf-8") if isinstance(payload, dict) else payload
    resp = MagicMock()
    resp.status = status
    resp.read.return_value = raw
    resp.__enter__.return_value = resp
    resp.__exit__.return_value = False
    return resp


def test_load_api_key_from_dotenv(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("PIXELLAB_API_KEY", raising=False)
    env_file = tmp_path / ".env"
    env_file.write_text("PIXELLAB_API_KEY=pixl_test_123\n", encoding="utf-8")
    assert pc.load_api_key(env_file) == "pixl_test_123"


def test_load_api_key_prefers_env_and_errors_when_missing(tmp_path: Path, monkeypatch):
    env_file = tmp_path / ".env"
    env_file.write_text('PIXELLAB_API_KEY="pixl_from_file"\n', encoding="utf-8")
    monkeypatch.setenv("PIXELLAB_API_KEY", "pixl_from_env")
    assert pc.load_api_key(env_file) == "pixl_from_env"

    monkeypatch.delenv("PIXELLAB_API_KEY", raising=False)
    assert pc.load_api_key(env_file) == "pixl_from_file"

    missing = tmp_path / "missing.env"
    with pytest.raises(RuntimeError, match="PIXELLAB_API_KEY"):
        pc.load_api_key(missing)


def test_build_pro_flash_payload_with_style_image(tmp_path: Path):
    anchor = tmp_path / "anchor.png"
    anchor.write_bytes(_make_png_bytes(32, 32, "RGBA"))

    client = pc.PixelLabClient("pixl_dummy")
    payload = client.build_pro_flash_payload(
        description="chibi anime girl with blonde hair",
        width=32,
        height=32,
        no_background=True,
        style_image_path=anchor,
        style_usage="Match chibi big-head proportions and pixel outline",
        copy_palette=False,
        seed=42,
    )
    assert payload["image_size"] == {"width": 32, "height": 32}
    assert payload["no_background"] is True
    assert payload["style_options"] == {
        "color_palette": False,
        "outline": True,
        "detail": True,
        "shading": True,
    }
    assert payload["style_image"]["size"] == {"width": 32, "height": 32}
    assert payload["style_image"]["image"]["type"] == "base64"
    assert payload["style_image"]["image"]["format"] == "png"
    assert payload["style_image"]["usage_description"] == "Match chibi big-head proportions and pixel outline"


def test_build_pro_flash_payload_omits_optional_style_fields(tmp_path: Path):
    client = pc.PixelLabClient("pixl_dummy")
    plain = client.build_pro_flash_payload(
        description="sakura slope scene",
        width=96,
        height=64,
        no_background=False,
        seed=7,
    )
    assert plain == {
        "description": "sakura slope scene",
        "image_size": {"width": 96, "height": 64},
        "no_background": False,
        "seed": 7,
    }

    scene_ref = tmp_path / "scene_ref.png"
    scene_ref.write_bytes(_make_png_bytes(96, 64, "RGB"))
    styled_no_usage = client.build_pro_flash_payload(
        description="dusk classroom",
        width=96,
        height=64,
        no_background=False,
        style_image_path=scene_ref,
        style_usage=None,
        copy_palette=True,
    )
    assert "usage_description" not in styled_no_usage["style_image"]
    assert styled_no_usage["style_image"]["size"] == {"width": 96, "height": 64}
    assert styled_no_usage["style_options"]["color_palette"] is True


def test_get_balance_and_create_image_pro_flash_requests():
    client = pc.PixelLabClient("pixl_secret_token", base_url="https://api.pixellab.ai/v2")
    captured_requests = []

    def fake_urlopen(req, timeout=None):
        captured_requests.append((req, timeout))
        if req.full_url.endswith("/balance"):
            return _mock_http_response({"subscription": {"generations": 1995, "total": 2000}})
        return _mock_http_response({"background_job_id": "job-abc", "status": "processing"}, status=202)

    with patch("urllib.request.urlopen", side_effect=fake_urlopen):
        bal = client.get_balance()
        assert bal["subscription"]["generations"] == 1995

        created = client.create_image_pro_flash(
            description="chibi saber",
            width=32,
            height=32,
            no_background=True,
            seed=1,
        )
        assert created["background_job_id"] == "job-abc"

    assert len(captured_requests) == 2
    bal_req, _ = captured_requests[0]
    assert bal_req.full_url == "https://api.pixellab.ai/v2/balance"
    assert bal_req.get_method() == "GET"
    assert bal_req.headers.get("Authorization") == "Bearer pixl_secret_token"

    create_req, _ = captured_requests[1]
    assert create_req.full_url == "https://api.pixellab.ai/v2/create-image-pro-flash"
    assert create_req.get_method() == "POST"
    assert create_req.headers.get("Authorization") == "Bearer pixl_secret_token"
    sent_body = json.loads(create_req.data.decode("utf-8"))
    assert sent_body["image_size"] == {"width": 32, "height": 32}


def test_retries_on_429_5xx_and_transient_errors():
    client = pc.PixelLabClient("pixl_dummy")
    err_429 = urllib.error.HTTPError(
        url="https://api.pixellab.ai/v2/balance",
        code=429,
        msg="Too Many Requests",
        hdrs=None,
        fp=io.BytesIO(b'{"detail":"rate limit"}'),
    )
    err_503 = urllib.error.HTTPError(
        url="https://api.pixellab.ai/v2/balance",
        code=503,
        msg="Service Unavailable",
        hdrs=None,
        fp=io.BytesIO(b"unavailable"),
    )
    err_net = urllib.error.URLError("temporary network glitch")

    sleeps = []
    with patch(
        "urllib.request.urlopen",
        side_effect=[err_429, err_503, err_net, _mock_http_response({"ok": True})],
    ), patch("time.sleep", side_effect=lambda s: sleeps.append(s)):
        res = client.get_balance()
        assert res == {"ok": True}
        assert len(sleeps) == 3
        assert sleeps[0] < sleeps[1] < sleeps[2]


def test_poll_job_completes_and_handles_failure_or_timeout():
    client = pc.PixelLabClient("pixl_dummy")
    responses = [
        _mock_http_response({"id": "j1", "status": "processing"}),
        _mock_http_response({"id": "j1", "status": "completed", "last_response": {"ok": 1}}),
    ]
    with patch("urllib.request.urlopen", side_effect=responses), patch("time.sleep"):
        done = client.poll_job("j1", interval=0.01, max_wait=5.0)
        assert done["status"] == "completed"

    with patch(
        "urllib.request.urlopen",
        return_value=_mock_http_response({"id": "j2", "status": "failed", "last_response": {"error": "boom"}}),
    ):
        with pytest.raises(RuntimeError, match="failed"):
            client.poll_job("j2", interval=0.01, max_wait=5.0)

    clock = iter([0.0, 1.0, 2.5, 5.0])
    with patch(
        "urllib.request.urlopen",
        return_value=_mock_http_response({"id": "j3", "status": "processing"}),
    ), patch("time.monotonic", side_effect=lambda: next(clock)), patch("time.sleep"):
        with pytest.raises(RuntimeError, match="timed out|timeout"):
            client.poll_job("j3", interval=1.0, max_wait=3.0)


def test_extract_png_bytes_handles_images_list_and_image_object():
    raw = _make_png_bytes(32, 32, "RGBA")
    b64 = base64.b64encode(raw).decode("ascii")

    r1 = {"last_response": {"images": [{"base64": b64}]}}
    assert pc.PixelLabClient.extract_png_bytes(r1) == raw

    r2 = {"last_response": {"image": {"base64": b64}}}
    assert pc.PixelLabClient.extract_png_bytes(r2) == raw

    r3 = {"last_response": {"images": [b64]}}
    assert pc.PixelLabClient.extract_png_bytes(r3) == raw


def test_extract_png_bytes_falls_back_to_image_url():
    raw = _make_png_bytes(32, 32, "RGBA")
    r_url = {"last_response": {"image_url": "https://cdn.pixellab.ai/out/1.png"}}
    r_list_url = {"last_response": {"images": [{"url": "https://cdn.pixellab.ai/out/2.png"}]}}

    with patch("urllib.request.urlopen", side_effect=[_mock_http_response(raw), _mock_http_response(raw)]):
        assert pc.PixelLabClient.extract_png_bytes(r_url) == raw
        assert pc.PixelLabClient.extract_png_bytes(r_list_url) == raw


def test_generate_and_save_validates_dimensions_and_alpha(tmp_path: Path):
    raw = _make_png_bytes(32, 32, "RGBA")
    b64 = base64.b64encode(raw).decode("ascii")
    client = pc.PixelLabClient("pixl_dummy")

    with patch.object(client, "create_image_pro_flash", return_value={"background_job_id": "job-1"}), \
         patch.object(client, "poll_job", return_value={"status": "completed", "last_response": {"images": [{"base64": b64}]}}):
        out = tmp_path / "saber.png"
        client.generate_and_save(out, description="saber", width=32, height=32, no_background=True)
        assert out.exists()
        saved = Image.open(out)
        assert saved.size == (32, 32)
        assert saved.mode == "RGBA"


def test_generate_and_save_rejects_wrong_dimensions(tmp_path: Path):
    raw = _make_png_bytes(64, 64, "RGBA")
    b64 = base64.b64encode(raw).decode("ascii")
    client = pc.PixelLabClient("pixl_dummy")

    with patch.object(client, "create_image_pro_flash", return_value={"background_job_id": "job-2"}), \
         patch.object(client, "poll_job", return_value={"status": "completed", "last_response": {"images": [{"base64": b64}]}}):
        out = tmp_path / "bad.png"
        with pytest.raises(ValueError, match="Expected 32x32"):
            client.generate_and_save(out, description="bad", width=32, height=32, no_background=True)


def test_generate_and_save_validates_rgba_vs_opaque_scene(tmp_path: Path):
    rgb_sprite = _make_png_bytes(32, 32, "RGB")
    b64_rgb_sprite = base64.b64encode(rgb_sprite).decode("ascii")
    client = pc.PixelLabClient("pixl_dummy")

    with patch.object(client, "create_image_pro_flash", return_value={"background_job_id": "job-3"}), \
         patch.object(client, "poll_job", return_value={"status": "completed", "last_response": {"images": [{"base64": b64_rgb_sprite}]}}):
        out_bad = tmp_path / "opaque_sprite.png"
        with pytest.raises(ValueError, match="RGBA"):
            client.generate_and_save(out_bad, description="saber", width=32, height=32, no_background=True)
        assert not out_bad.exists()

    rgb_scene = _make_png_bytes(96, 64, "RGB")
    b64_scene = base64.b64encode(rgb_scene).decode("ascii")
    with patch.object(client, "create_image_pro_flash", return_value={"background_job_id": "job-4"}), \
         patch.object(client, "poll_job", return_value={"status": "completed", "last_response": {"images": [{"base64": b64_scene}]}}):
        out_scene = tmp_path / "nested" / "scene.png"
        client.generate_and_save(out_scene, description="sakura", width=96, height=64, no_background=False)
        assert out_scene.exists()
        assert Image.open(out_scene).size == (96, 64)


def test_generate_and_save_rejects_jpeg_payload(tmp_path: Path):
    jpeg_img = Image.new("RGB", (32, 32), (100, 150, 200))
    buf = io.BytesIO()
    jpeg_img.save(buf, format="JPEG")
    b64_jpeg = base64.b64encode(buf.getvalue()).decode("ascii")
    client = pc.PixelLabClient("pixl_dummy")

    for idx, no_bg in enumerate((False, True), start=5):
        with patch.object(client, "create_image_pro_flash", return_value={"background_job_id": f"job-{idx}"}), \
             patch.object(client, "poll_job", return_value={"status": "completed", "last_response": {"images": [{"base64": b64_jpeg}]}}):
            out_jpeg = tmp_path / f"fake_{idx}.png"
            with pytest.raises(ValueError, match="Expected PNG format"):
                client.generate_and_save(out_jpeg, description="saber", width=32, height=32, no_background=no_bg)
            assert not out_jpeg.exists()


def test_build_edit_pro_flash_payload_and_post_request(tmp_path: Path):
    base_doll = tmp_path / "base_doll.png"
    raw_doll = _make_png_bytes(32, 32, "RGBA")
    base_doll.write_bytes(raw_doll)

    client = pc.PixelLabClient("pixl_edit_token", base_url="https://api.pixellab.ai/v2")
    payload = client.build_edit_pro_flash_payload(
        image_path=base_doll,
        description="Dress base doll as Saber",
        no_background=True,
        use_color_palette_correction=False,
        seed=12,
    )
    assert payload == {
        "image": {
            "type": "base64",
            "base64": base64.b64encode(raw_doll).decode("ascii"),
            "format": "png",
        },
        "method": "text",
        "description": "Dress base doll as Saber",
        "no_background": True,
        "use_color_palette_correction": False,
        "seed": 12,
    }

    captured = []

    def fake_urlopen(req, timeout=None):
        captured.append(req)
        return _mock_http_response({"background_job_id": "job-edit-1", "status": "processing"}, status=202)

    with patch("urllib.request.urlopen", side_effect=fake_urlopen):
        resp = client.edit_image_pro_flash(
            image_path=base_doll,
            description="Dress base doll as Saber",
            no_background=True,
            use_color_palette_correction=False,
            seed=12,
        )
        assert resp["background_job_id"] == "job-edit-1"

    assert len(captured) == 1
    assert captured[0].full_url == "https://api.pixellab.ai/v2/edit-image-pro-flash"
    assert captured[0].get_method() == "POST"
    sent = json.loads(captured[0].data.decode("utf-8"))
    assert sent["method"] == "text"
    assert sent["no_background"] is True
    assert sent["use_color_palette_correction"] is False
    assert sent["seed"] == 12


def test_edit_and_save_validates_png_dimensions_rgba_and_writes_atomically(tmp_path: Path):
    base_doll = tmp_path / "base_doll.png"
    base_doll.write_bytes(_make_png_bytes(32, 32, "RGBA"))

    out_png = _make_png_bytes(32, 32, "RGBA")
    b64_ok = base64.b64encode(out_png).decode("ascii")
    client = pc.PixelLabClient("pixl_dummy")

    with patch.object(client, "edit_image_pro_flash", return_value={"background_job_id": "job-e1"}) as mock_edit, \
         patch.object(client, "poll_job", return_value={"status": "completed", "last_response": {"images": [{"base64": b64_ok}]}}):
        out_path = tmp_path / "sprites" / "saber.png"
        client.edit_and_save(
            out_path,
            image_path=base_doll,
            description="Dress base doll as Saber",
            width=32,
            height=32,
            no_background=True,
            use_color_palette_correction=False,
            seed=0,
        )
        mock_edit.assert_called_once_with(
            image_path=base_doll,
            description="Dress base doll as Saber",
            no_background=True,
            use_color_palette_correction=False,
            seed=0,
        )
        assert out_path.is_file()
        assert list(out_path.parent.iterdir()) == [out_path]
        with Image.open(out_path) as im:
            assert im.format == "PNG"
            assert im.size == (32, 32)
            assert im.mode == "RGBA"

    # Reject wrong dimensions without modifying existing target or leaving temp files
    bad_size_b64 = base64.b64encode(_make_png_bytes(16, 16, "RGBA")).decode("ascii")
    with patch.object(client, "edit_image_pro_flash", return_value={"background_job_id": "job-e2"}), \
         patch.object(client, "poll_job", return_value={"status": "completed", "last_response": {"images": [{"base64": bad_size_b64}]}}):
        bad_out = tmp_path / "sprites" / "bad_size.png"
        with pytest.raises(ValueError, match="Expected 32x32"):
            client.edit_and_save(
                bad_out,
                image_path=base_doll,
                description="bad",
                width=32,
                height=32,
                no_background=True,
            )
        assert not bad_out.exists()

    # Reject non-RGBA when no_background=True
    rgb_b64 = base64.b64encode(_make_png_bytes(32, 32, "RGB")).decode("ascii")
    with patch.object(client, "edit_image_pro_flash", return_value={"background_job_id": "job-e3"}), \
         patch.object(client, "poll_job", return_value={"status": "completed", "last_response": {"images": [{"base64": rgb_b64}]}}):
        bad_rgba = tmp_path / "sprites" / "bad_rgba.png"
        with pytest.raises(ValueError, match="RGBA"):
            client.edit_and_save(
                bad_rgba,
                image_path=base_doll,
                description="bad",
                width=32,
                height=32,
                no_background=True,
            )
        assert not bad_rgba.exists()


