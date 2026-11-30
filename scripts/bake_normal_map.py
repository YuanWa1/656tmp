"""Bake the normal map: three spheres resting on a table, seen from straight above.

The renderer has no geometry. Everything it knows about the scene comes from
the images written here:

  normal.png   surface normal, encoded rgb = n * 0.5 + 0.5
  objects.png  per-sphere coverage: R = white, G = glass, B = gold

Image space is the scene's ground plane: +X right, +Y up the image, +Z out of
the table toward the viewer. The table therefore encodes as (128, 128, 255),
the standard tangent-space convention. Only the upper half of each sphere is
visible from above, so that is what the normal map describes.

Usage: python3 scripts/bake_normal_map.py [size]
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

SIZE = int(sys.argv[1]) if len(sys.argv) > 1 else 1024
SUPERSAMPLE = 3  # per axis
OUT_DIR = Path(__file__).resolve().parent.parent / "public" / "normalmap"

# (center x, center y, radius) in image units: the image spans [0, 1] on both
# axes, y pointing up. Order matches the objects.png channels.
SPHERES = [
    (0.32, 0.42, 0.17),  # R: white, diffuse
    (0.71, 0.36, 0.14),  # G: glass
    (0.60, 0.75, 0.10),  # B: gold
]


def main():
    s = SIZE * SUPERSAMPLE
    coords = (np.arange(s) + 0.5) / s
    x, y = np.meshgrid(coords, 1.0 - coords)  # row 0 is the top of the image

    normal = np.zeros((s, s, 3))
    normal[..., 2] = 1.0
    coverage = np.zeros((s, s, 3))
    for i, (cx, cy, r) in enumerate(SPHERES):
        dx, dy = x - cx, y - cy
        inside = dx * dx + dy * dy < r * r
        dz = np.sqrt(np.maximum(r * r - dx * dx - dy * dy, 0.0))
        normal[inside] = np.stack([dx, dy, dz], axis=-1)[inside] / r
        coverage[inside, i] = 1.0

    def downsample(a):
        return a.reshape(SIZE, SUPERSAMPLE, SIZE, SUPERSAMPLE, -1).mean(axis=(1, 3))

    n = downsample(normal)
    n /= np.linalg.norm(n, axis=-1, keepdims=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    rgb = np.clip(np.round((n * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint8)
    Image.fromarray(rgb, "RGB").save(OUT_DIR / "normal.png")
    objects = np.round(downsample(coverage) * 255.0).astype(np.uint8)
    Image.fromarray(objects, "RGB").save(OUT_DIR / "objects.png")
    print(f"wrote {SIZE}x{SIZE} maps to {OUT_DIR}")


if __name__ == "__main__":
    main()
