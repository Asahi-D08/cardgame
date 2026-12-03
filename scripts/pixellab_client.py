"""PixelLab v2 API client with env key loading, job polling, retries, and PNG validation."""

from __future__ import annotations

import base64
import io
import json
import os
import socket
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from PIL import Image

DEFAULT_BASE_URL = "https://api.pixellab.ai/v2"
USER_AGENT = "acg-pixel-cards/1.0"


def load_api_key(env_path: Path | None = None) -> str:
    """Load PIXELLAB_API_KEY from environment or a local .env file."""
    env_val = os.environ.get("PIXELLAB_API_KEY", "").strip()
    if env_val:
        return env_val

    resolved_path = (
        Path(env_path)
        if env_path is not None
        else Path(__file__).resolve().parents[1] / ".env"
    )
    if resolved_path.is_file():
        for raw_line in resolved_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[len("export ") :].strip()
            if "=" not in line:
                continue
            key, val = line.split("=", 1)
            if key.strip() == "PIXELLAB_API_KEY":
                cleaned = val.strip()
                if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ("'", '"'):
                    cleaned = cleaned[1:-1].strip()
                if cleaned:
                    return cleaned

    raise RuntimeError(f"PIXELLAB_API_KEY not found in environment or {resolved_path}")


def _decode_base64_png(value: str) -> bytes:
    data = value.strip()
    if data.startswith("data:") and "," in data:
        data = data.split(",", 1)[1]
    return base64.b64decode(data)


def _fetch_with_retries(
    method: str,
    url: str,
    *,
    headers: dict[str, str],
    data: bytes | None = None,
    timeout: float = 60.0,
    max_retries: int = 3,
    base_backoff: float = 1.0,
) -> bytes:
    for attempt in range(max_retries + 1):
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            body = ""
            if exc.fp is not None:
                try:
                    body = exc.read().decode("utf-8", errors="replace")
                except Exception:
                    body = ""
            retryable = exc.code == 429 or 500 <= exc.code < 600
            if retryable and attempt < max_retries:
                time.sleep(base_backoff * (2**attempt))
                continue
            raise RuntimeError(
                f"PixelLab API HTTP {exc.code} on {method} {url}: {body or exc.reason}"
            ) from exc
        except (urllib.error.URLError, TimeoutError, socket.timeout) as exc:
            if attempt < max_retries:
                time.sleep(base_backoff * (2**attempt))
                continue
            raise RuntimeError(
                f"PixelLab network error on {method} {url}: {exc}"
            ) from exc

    raise RuntimeError(f"Unreachable retry exhaustion for {method} {url}")


class PixelLabClient:
    """Minimal stdlib + Pillow client for PixelLab v2 Pro Flash endpoints."""

    def __init__(
        self,
        api_key: str,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = 60.0,
    ) -> None:
        cleaned_key = api_key.strip()
        if not cleaned_key:
            raise ValueError("api_key must be a non-empty string")
        self.api_key = cleaned_key
        self.base_url = base_url.rstrip("/")
        self.timeout = float(timeout)

    def _request_json(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        url = f"{self.base_url}/{path.lstrip('/')}"
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        }
        raw_body: bytes | None = None
        if payload is not None:
            raw_body = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"

        resp_bytes = _fetch_with_retries(
            method,
            url,
            headers=headers,
            data=raw_body,
            timeout=self.timeout,
        )
        return json.loads(resp_bytes.decode("utf-8"))

    def get_balance(self) -> dict[str, Any]:
        """Return account credits and subscription generation balance."""
        return self._request_json("GET", "/balance")

    def build_pro_flash_payload(
        self,
        description: str,
        width: int,
        height: int,
        no_background: bool = True,
        style_image_path: Path | None = None,
        style_usage: str | None = None,
        copy_palette: bool = False,
        seed: int = 0,
    ) -> dict[str, Any]:
        """Construct JSON request payload for POST /v2/create-image-pro-flash."""
        payload: dict[str, Any] = {
            "description": description,
            "image_size": {"width": int(width), "height": int(height)},
            "no_background": bool(no_background),
            "seed": int(seed),
        }

        if style_image_path is not None:
            style_path = Path(style_image_path)
            raw_bytes = style_path.read_bytes()
            with Image.open(io.BytesIO(raw_bytes)) as style_img:
                sw, sh = style_img.size

            style_image_obj: dict[str, Any] = {
                "image": {
                    "type": "base64",
                    "base64": base64.b64encode(raw_bytes).decode("ascii"),
                    "format": "png",
                },
                "size": {"width": int(sw), "height": int(sh)},
            }
            if style_usage is not None:
                style_image_obj["usage_description"] = style_usage

            payload["style_image"] = style_image_obj
            payload["style_options"] = {
                "color_palette": bool(copy_palette),
                "outline": True,
                "detail": True,
                "shading": True,
            }

        return payload

    def create_image_pro_flash(
        self,
        description: str,
        width: int,
        height: int,
        no_background: bool = True,
        style_image_path: Path | None = None,
        style_usage: str | None = None,
        copy_palette: bool = False,
        seed: int = 0,
    ) -> dict[str, Any]:
        """Submit a Pro Flash image generation job and return job metadata."""
        payload = self.build_pro_flash_payload(
            description=description,
            width=width,
            height=height,
            no_background=no_background,
            style_image_path=style_image_path,
            style_usage=style_usage,
            copy_palette=copy_palette,
            seed=seed,
        )
        return self._request_json("POST", "/create-image-pro-flash", payload)

    def build_edit_pro_flash_payload(
        self,
        image_path: Path,
        description: str,
        no_background: bool = True,
        use_color_palette_correction: bool = False,
        seed: int = 0,
    ) -> dict[str, Any]:
        """Construct JSON request payload for POST /v2/edit-image-pro-flash."""
        raw_bytes = Path(image_path).read_bytes()
        return {
            "image": {
                "type": "base64",
                "base64": base64.b64encode(raw_bytes).decode("ascii"),
                "format": "png",
            },
            "method": "text",
            "description": description,
            "no_background": bool(no_background),
            "use_color_palette_correction": bool(use_color_palette_correction),
            "seed": int(seed),
        }

    def edit_image_pro_flash(
        self,
        image_path: Path,
        description: str,
        no_background: bool = True,
        use_color_palette_correction: bool = False,
        seed: int = 0,
    ) -> dict[str, Any]:
        """Submit a Pro Flash image edit job and return job metadata."""
        payload = self.build_edit_pro_flash_payload(
            image_path=image_path,
            description=description,
            no_background=no_background,
            use_color_palette_correction=use_color_palette_correction,
            seed=seed,
        )
        return self._request_json("POST", "/edit-image-pro-flash", payload)

    def poll_job(
        self,
        job_id: str,
        interval: float = 3.0,
        max_wait: float = 240.0,
    ) -> dict[str, Any]:
        """Poll GET /v2/background-jobs/{job_id} until status is completed."""
        start = time.monotonic()
        while True:
            result = self._request_json("GET", f"/background-jobs/{job_id}")
            status = result.get("status")
            if status == "completed":
                return result
            if status == "failed":
                raise RuntimeError(
                    f"PixelLab job {job_id} failed: {result.get('last_response') or result}"
                )

            elapsed = time.monotonic() - start
            if elapsed >= max_wait:
                raise RuntimeError(
                    f"PixelLab job {job_id} timed out after {elapsed:.1f}s (status={status})"
                )
            time.sleep(min(interval, max(0.0, max_wait - elapsed)))

    @staticmethod
    def extract_png_bytes(job_result: dict[str, Any]) -> bytes:
        """Extract raw PNG bytes from a completed background job payload."""
        last = (
            job_result.get("last_response")
            if isinstance(job_result.get("last_response"), dict)
            else job_result
        )

        images = last.get("images")
        if isinstance(images, list) and images:
            first = images[0]
            if isinstance(first, dict):
                if isinstance(first.get("base64"), str) and first["base64"]:
                    return _decode_base64_png(first["base64"])
                nested_img = first.get("image")
                if isinstance(nested_img, dict) and isinstance(nested_img.get("base64"), str) and nested_img["base64"]:
                    return _decode_base64_png(nested_img["base64"])
            elif isinstance(first, str) and first:
                return _decode_base64_png(first)

        image_obj = last.get("image")
        if isinstance(image_obj, dict) and isinstance(image_obj.get("base64"), str) and image_obj["base64"]:
            return _decode_base64_png(image_obj["base64"])
        if isinstance(image_obj, str) and image_obj:
            return _decode_base64_png(image_obj)

        image_url = last.get("image_url") or last.get("url")
        if not image_url and isinstance(images, list) and images and isinstance(images[0], dict):
            image_url = images[0].get("url") or images[0].get("image_url")
        if not image_url and isinstance(image_obj, dict):
            image_url = image_obj.get("url") or image_obj.get("image_url")

        if isinstance(image_url, str) and image_url:
            return _fetch_with_retries(
                "GET",
                image_url,
                headers={"User-Agent": USER_AGENT},
            )

        raise ValueError(f"Could not extract PNG bytes from job result keys: {list(last.keys())}")

    @staticmethod
    def _validate_and_write_png(
        output_path: Path,
        png_bytes: bytes,
        *,
        width: int,
        height: int,
        no_background: bool,
    ) -> None:
        with Image.open(io.BytesIO(png_bytes)) as img:
            actual_format = img.format
            img.load()
            actual_w, actual_h = img.size
            actual_mode = img.mode

        if actual_format != "PNG":
            raise ValueError(f"Expected PNG format, got {actual_format!r}")
        if (actual_w, actual_h) != (width, height):
            raise ValueError(f"Expected {width}x{height} PNG, got {actual_w}x{actual_h}")
        if no_background and actual_mode != "RGBA":
            raise ValueError(
                f"Expected RGBA PNG when no_background=True, got mode {actual_mode}"
            )

        out_path = Path(output_path)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = out_path.with_name(
            f".{out_path.name}.{os.getpid()}.{threading.get_ident()}.tmp"
        )
        try:
            tmp_path.write_bytes(png_bytes)
            os.replace(tmp_path, out_path)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

    def generate_and_save(self, output_path: Path, **kwargs: Any) -> dict[str, Any]:
        """Generate an image, poll to completion, validate PNG format/dimensions/alpha, and write PNG."""
        poll_interval = float(kwargs.pop("poll_interval", 3.0))
        max_wait = float(kwargs.pop("max_wait", 240.0))
        width = int(kwargs["width"])
        height = int(kwargs["height"])
        no_background = bool(kwargs.get("no_background", True))

        created = self.create_image_pro_flash(**kwargs)
        job_id = created.get("background_job_id") or created.get("id")
        if not job_id:
            raise RuntimeError(f"PixelLab create_image_pro_flash returned no background_job_id: {created}")

        job_result = self.poll_job(job_id, interval=poll_interval, max_wait=max_wait)
        png_bytes = self.extract_png_bytes(job_result)
        self._validate_and_write_png(
            output_path,
            png_bytes,
            width=width,
            height=height,
            no_background=no_background,
        )
        return {**created, **job_result}

    def edit_and_save(
        self,
        output_path: Path,
        *,
        image_path: Path,
        description: str,
        width: int,
        height: int,
        no_background: bool = True,
        use_color_palette_correction: bool = False,
        seed: int = 0,
        poll_interval: float = 3.0,
        max_wait: float = 240.0,
    ) -> dict[str, Any]:
        """Edit an image via /edit-image-pro-flash, poll, validate PNG/dimensions/alpha, and write atomically."""
        created = self.edit_image_pro_flash(
            image_path=image_path,
            description=description,
            no_background=no_background,
            use_color_palette_correction=use_color_palette_correction,
            seed=seed,
        )
        job_id = created.get("background_job_id") or created.get("id")
        if not job_id:
            raise RuntimeError(
                f"PixelLab edit_image_pro_flash returned no background_job_id: {created}"
            )

        job_result = self.poll_job(job_id, interval=float(poll_interval), max_wait=float(max_wait))
        png_bytes = self.extract_png_bytes(job_result)
        self._validate_and_write_png(
            output_path,
            png_bytes,
            width=int(width),
            height=int(height),
            no_background=bool(no_background),
        )
        return {**created, **job_result}
