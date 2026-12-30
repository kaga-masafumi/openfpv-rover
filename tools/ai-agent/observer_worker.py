#!/usr/bin/python3
"""Answer one approved camera question from the ground station over stdio."""

import asyncio
import io
import json
import sys
from pathlib import Path

from PIL import Image, ImageOps

from check_stdio import check_stdio

MAX_JPEG = 512 * 1400


def main():
    codex, profile, workdir = map(Path, sys.argv[1:])
    metadata = json.loads(sys.stdin.buffer.readline(4096))
    jpeg = sys.stdin.buffer.read(MAX_JPEG + 1)
    if not 0 < len(jpeg) <= MAX_JPEG:
        raise ValueError("invalid JPEG size")
    image_path = Path(workdir) / "observation.jpg"
    with Image.open(io.BytesIO(jpeg), formats=["JPEG"]) as original:
        if original.width * original.height > 2_000_000:
            raise ValueError("invalid frame dimensions")
        image = original.convert("RGB")
    orientation = metadata["orientation"]
    if orientation["mirrored"]:
        image = ImageOps.mirror(image)
    if orientation["rotated"]:
        image = image.transpose(Image.Transpose.ROTATE_180)
    height = metadata.get("watch_height")
    if height is not None:
        image.thumbnail((height * 4 // 3, height), Image.Resampling.LANCZOS)
    image.save(image_path, quality=82 if height is not None else 92)
    answer = asyncio.run(check_stdio(
        str(codex), str(workdir), str(profile), True, image_path, observer=metadata,
    ))
    if height is not None:
        answer["image_bytes"] = image_path.stat().st_size
    print(json.dumps(answer))


if __name__ == "__main__":
    main()
