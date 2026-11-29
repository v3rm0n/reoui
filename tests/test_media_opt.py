import shutil
import subprocess
from pathlib import Path

import pytest
from PIL import Image

from reoui.media import proxy_command, run_media, sprite_command


def test_proxy_command_software_and_vaapi(tmp_path):
    src = tmp_path / "in.mp4"
    dst = tmp_path / "out.mp4"

    sw = proxy_command(src, dst, 10_000_000)
    assert "libx264" in sw
    assert "-vaapi_device" not in sw

    vaapi = proxy_command(src, dst, 10_000_000, hwaccel="vaapi", vaapi_device="/dev/dri/renderD128")
    assert "-vaapi_device" in vaapi
    assert "/dev/dri/renderD128" in vaapi
    assert "h264_vaapi" in vaapi
    assert "libx264" not in vaapi


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
def test_single_pass_sprite_command_produces_6x2_sheet(tmp_path):
    clip = tmp_path / "clip.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=3:size=320x180:rate=10",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-y",
            str(clip),
        ],
        check=True,
    )
    timestamps = [round(i * 2.5 / 11, 3) for i in range(12)]
    out = tmp_path / "sprite.jpg"
    run_media(sprite_command(clip, timestamps, out), timeout=30)
    assert out.is_file() and out.stat().st_size > 0
    with Image.open(out) as img:
        assert img.size == (240 * 6, 135 * 2)
