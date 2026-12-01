#!/usr/bin/env python3
"""Generate the original, monochrome ProcOrbit desktop icon.

The artwork is drawn from geometric primitives defined in this file. It uses
no copied logo, external image, font, third-party package, or production
runtime dependency. The supplied orbit sketch informed the motif; this is a
new procedural drawing with a monochrome palette.
"""
from __future__ import annotations

import math
import struct
from pathlib import Path

SIZES = (16, 24, 32, 48)
DESIGN_SIZE = 48
SAMPLES = 4
BACKGROUND = (21, 22, 25, 255)  # #151619
BORDER = (49, 51, 56, 255)       # #313338
MARK = (241, 243, 245, 255)      # #F1F3F5
NODE = (205, 209, 214, 255)      # #CDD1D6
TRANSPARENT = (0, 0, 0, 0)


def _rounded_square(x: float, y: float, half: float, radius: float) -> bool:
    cx = min(max(x, -half + radius), half - radius)
    cy = min(max(y, -half + radius), half - radius)
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2


def _orbit_distance(x: float, y: float) -> float:
    # An original 45-degree elliptical orbit, measured in design pixels.
    angle = math.radians(-45)
    cosine, sine = math.cos(angle), math.sin(angle)
    u = x * cosine + y * sine
    v = -x * sine + y * cosine
    rx, ry = 17.0, 10.0
    radial = math.sqrt((u / rx) ** 2 + (v / ry) ** 2)
    return abs(radial - 1.0) * ry


def _sample_color(x: float, y: float) -> tuple[int, int, int, int]:
    if not _rounded_square(x, y, 22.0, 7.0):
        return TRANSPARENT

    color = BACKGROUND
    if not _rounded_square(x, y, 21.0, 6.0):
        color = BORDER

    if _orbit_distance(x, y) <= 1.35:
        color = MARK

    # Central process node and one satellite node make the mark legible at 16 px.
    if (x + 3.0) ** 2 + y ** 2 <= 3.0 ** 2:
        color = NODE
    if (x - 12.0) ** 2 + (y + 12.0) ** 2 <= 3.1 ** 2:
        color = MARK
    return color


def make_pixels(size: int) -> list[tuple[int, int, int, int]]:
    if size not in SIZES:
        raise ValueError(f"unsupported icon size: {size}")
    scale = size / DESIGN_SIZE
    pixels = []
    sample_count = SAMPLES * SAMPLES
    for py in range(size):
        for px in range(size):
            totals = [0, 0, 0, 0]
            for sy in range(SAMPLES):
                for sx in range(SAMPLES):
                    x = ((px + (sx + 0.5) / SAMPLES) / scale) - DESIGN_SIZE / 2
                    y = ((py + (sy + 0.5) / SAMPLES) / scale) - DESIGN_SIZE / 2
                    color = _sample_color(x, y)
                    for channel in range(4):
                        totals[channel] += color[channel]
            pixels.append(tuple((value + sample_count // 2) // sample_count for value in totals))
    return pixels


def _dib_image(size: int) -> bytes:
    pixels = make_pixels(size)
    xor = bytearray()
    mask_rows = []
    mask_stride = ((size + 31) // 32) * 4
    for y in range(size - 1, -1, -1):
        row_mask = bytearray(mask_stride)
        for x in range(size):
            red, green, blue, alpha = pixels[y * size + x]
            xor.extend((blue, green, red, alpha))
            if alpha == 0:
                row_mask[x // 8] |= 1 << (7 - (x % 8))
        mask_rows.append(bytes(row_mask))
    and_mask = b"".join(mask_rows)
    header = struct.pack(
        "<IIIHHIIIIII", 40, size, size * 2, 1, 32, 0,
        len(xor), 0, 0, 0, 0,
    )
    return header + bytes(xor) + and_mask


def build_ico() -> bytes:
    images = [_dib_image(size) for size in SIZES]
    offset = 6 + 16 * len(images)
    entries = []
    for size, image in zip(SIZES, images):
        entries.append(struct.pack("<BBBBHHII", size, size, 0, 0, 1, 32, len(image), offset))
        offset += len(image)
    return struct.pack("<HHH", 0, 1, len(images)) + b"".join(entries) + b"".join(images)


def verify_ico(data: bytes) -> tuple[int, ...]:
    if len(data) < 6:
        raise ValueError("truncated ICO directory")
    reserved, icon_type, count = struct.unpack_from("<HHH", data, 0)
    if (reserved, icon_type, count) != (0, 1, len(SIZES)):
        raise ValueError("invalid ICO header")
    if len(data) < 6 + 16 * count:
        raise ValueError("truncated ICO entries")
    found = []
    ranges = []
    for index in range(count):
        entry_offset = 6 + 16 * index
        width, height, colors, reserved, planes, bits, length, offset = struct.unpack_from(
            "<BBBBHHII", data, entry_offset
        )
        if (width, height) != (SIZES[index], SIZES[index]) or colors != 0 or reserved != 0:
            raise ValueError("unexpected ICO dimensions or entry flags")
        if (planes, bits) != (1, 32) or offset + length > len(data):
            raise ValueError("invalid ICO image entry")
        dib_size, dib_width, dib_height, dib_planes, dib_bits, compression, image_size = struct.unpack_from(
            "<IIIHHII", data, offset
        )
        mask_size = ((width + 31) // 32) * 4 * height
        expected_xor = width * height * 4
        if (dib_size, dib_width, dib_height, dib_planes, dib_bits, compression) != (
            40, width, height * 2, 1, 32, 0
        ):
            raise ValueError("invalid DIB header")
        if image_size != expected_xor or length != 40 + expected_xor + mask_size:
            raise ValueError("invalid ICO image or transparency-mask length")
        ranges.append((offset, offset + length))
        found.append(width)
    if any(left[1] > right[0] for left, right in zip(sorted(ranges), sorted(ranges)[1:])):
        raise ValueError("overlapping ICO image data")
    return tuple(found)


def main() -> None:
    output = Path(__file__).resolve().parents[1] / "apps" / "desktop" / "icons" / "procorbit.ico"
    data = build_ico()
    sizes = verify_ico(data)
    output.write_bytes(data)
    if verify_ico(output.read_bytes()) != sizes:
        raise RuntimeError("written ICO failed validation")
    print(f"Generated {output} with variants: {', '.join(map(str, sizes))}")


if __name__ == "__main__":
    main()
