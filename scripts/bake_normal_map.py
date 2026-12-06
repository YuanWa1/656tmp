"""Bake the normal maps of a gold and glass interlace, seen from straight above.

The scene is a relief lying on a table: ribbons of gold and glass that weave
over and under each other as alternating knots. The renderer has no geometry;
everything it knows comes from the images written here:

  normal.png        normal of the visible surface, rgb = n * 0.5 + 0.5
  under_normal.png  normal of the gold layer alone, so the renderer can show
                    gold seen *through* glass where glass crosses over gold
  objects.png       coverage: R = gold visible, G = glass visible,
                    B = gold lying under visible glass

Image space is the table plane: +X right, +Y up the image, +Z out of the table
toward the viewer (the table encodes as (128, 128, 255)).

Construction:
  1. Each strand is a closed torus-knot-like curve: it winds p times around
     the center while its radius oscillates q times.
  2. All crossings (between and within strands) are found, and each strand is
     walked assigning over / under alternately. Any planar link diagram can be
     made alternating, and the phase of each further strand is chosen so that
     every crossing is over for one strand and under for the other.
  3. A strand's centerline rises toward its over-crossings and sinks toward its
     under-crossings, easing smoothly in between.
  4. Its cross-section is a half ellipse that meets the table at the ribbon's
     edges, so the whole relief is a continuous height field: the browser can
     integrate the normal map back into heights without extra assumptions.

Usage: python3 scripts/bake_normal_map.py [size]
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

SIZE = int(sys.argv[1]) if len(sys.argv) > 1 else 1024
SUPERSAMPLE = 2  # per axis
OUT_DIR = Path(__file__).resolve().parent.parent / "public" / "normalmap"

HALF_WIDTH = 0.017    # ribbon half width, image units
LIFT = 0.6            # crossing rise/sink, in half widths
PROFILE = 1.25        # vertical exaggeration of the cross-section

# (material, p windings, q radial waves, mean radius, wave amplitude, rotation)
STRANDS = [
    ("gold", 3, 8, 0.29, 0.13, 0.0),
    ("glass", 1, 8, 0.40, 0.05, np.pi / 8),
    ("glass", 2, 5, 0.075, 0.035, np.pi / 2),
]
SAMPLES = 9000  # points per strand


def strand_points(p, q, radius, amplitude, rotation):
    t = np.linspace(0.0, 2.0 * np.pi * p, SAMPLES, endpoint=False)
    r = radius + amplitude * np.cos(q * t / p)
    return np.stack([0.5 + r * np.cos(t + rotation), 0.5 + r * np.sin(t + rotation)], axis=-1)


def find_crossings(curves):
    """All proper crossings between segments: (strand a, index a, strand b, index b)."""
    segs = []
    for k, c in enumerate(curves):
        a, b = c, np.roll(c, -1, axis=0)
        segs.append((k, np.arange(len(c)), a, b))
    found = []
    for i, (ka, ia, a0, a1) in enumerate(segs):
        for kb, ib, b0, b1 in segs[i:]:
            # Coarse prune by bounding boxes on a grid of chunks.
            for s in range(0, len(a0), 600):
                p0, p1 = a0[s:s + 600, None], a1[s:s + 600, None]
                q0, q1 = b0[None], b1[None]
                d = p1 - p0
                e = q1 - q0
                den = d[..., 0] * e[..., 1] - d[..., 1] * e[..., 0]
                w = q0 - p0
                with np.errstate(divide="ignore", invalid="ignore"):
                    t = (w[..., 0] * e[..., 1] - w[..., 1] * e[..., 0]) / den
                    u = (w[..., 0] * d[..., 1] - w[..., 1] * d[..., 0]) / den
                hit = (np.abs(den) > 1e-12) & (t >= 0) & (t < 1) & (u >= 0) & (u < 1)
                for x, y in zip(*np.nonzero(hit)):
                    i_a, i_b = ia[s + x], ib[y]
                    if ka == kb:
                        gap = abs(int(i_a) - int(i_b))
                        if min(gap, len(a0) - gap) < 3 or i_a >= i_b:
                            continue  # neighbors, or the same crossing seen twice
                    found.append((ka, int(i_a), kb, int(i_b)))
    return found


def assign_over_under(curves, crossings):
    """state[(strand, index)] = +1 over / -1 under, alternating along each strand."""
    visits = {k: [] for k in range(len(curves))}
    for n, (ka, ia, kb, ib) in enumerate(crossings):
        visits[ka].append((ia, n, 0))
        visits[kb].append((ib, n, 1))
    for k in visits:
        visits[k].sort()
    state = {}
    for k in range(len(curves)):
        options = []
        for phase in (1, -1):
            trial = {(n, side): phase * (-1) ** j for j, (_, n, side) in enumerate(visits[k])}
            conflicts = 0
            for (n, side), s in trial.items():
                other = (n, 1 - side)
                if other in state and state[other] != -s:
                    conflicts += 1
                if other in trial and trial[other] != -s:
                    conflicts += 1
            options.append((conflicts, phase, trial))
        conflicts, _, trial = min(options, key=lambda o: o[0])
        if conflicts:
            raise RuntimeError(f"strand {k}: no consistent alternating assignment")
        state.update(trial)
    per_strand = {k: [] for k in range(len(curves))}
    for k in visits:
        for idx, n, side in visits[k]:
            per_strand[k].append((idx, state[(n, side)]))
    return per_strand


def centerline_lift(n_points, marks):
    """Smooth height offset along a closed strand: +1 at overs, -1 at unders."""
    lift = np.zeros(n_points)
    if not marks:
        return lift
    idx = np.array([m[0] for m in marks])
    val = np.array([m[1] for m in marks], dtype=float)
    order = np.argsort(idx)
    idx, val = idx[order], val[order]
    nxt_idx = np.roll(idx, -1)
    nxt_val = np.roll(val, -1)
    span = (nxt_idx - idx) % n_points
    span[span == 0] = n_points
    for i0, v0, v1, sp in zip(idx, val, nxt_val, span):
        j = np.arange(sp)
        f = 0.5 - 0.5 * np.cos(np.pi * j / sp)  # cosine ease between crossings
        lift[(i0 + j) % n_points] = v0 + (v1 - v0) * f
    return lift


def stamp(height, curve, lift, res):
    """Sweep a half-ellipse cross-section along the strand (max-composited)."""
    rad = HALF_WIDTH * res
    r = int(np.ceil(rad)) + 1
    oy, ox = np.mgrid[-r:r + 1, -r:r + 1]
    for (x, y), c in zip(curve, lift):
        cx, cy = x * res, (1.0 - y) * res
        ix, iy = int(cx), int(cy)
        dx = ox + ix + 0.5 - cx
        dy = oy + iy + 0.5 - cy
        rr = (dx * dx + dy * dy) / (rad * rad)
        peak = PROFILE * HALF_WIDTH * (1.0 + LIFT * c)
        z = np.where(rr < 1.0, peak * np.sqrt(np.maximum(1.0 - rr, 0.0)), 0.0)
        y0, y1, x0, x1 = iy - r, iy + r + 1, ix - r, ix + r + 1
        np.maximum(height[y0:y1, x0:x1], z, out=height[y0:y1, x0:x1])


def normals_from_height(h, res):
    gy, gx = np.gradient(h, 1.0 / res)  # gy along rows (downward)
    n = np.stack([-gx, gy, np.ones_like(h)], axis=-1)  # image y is up
    return n / np.linalg.norm(n, axis=-1, keepdims=True)


def main():
    res = SIZE * SUPERSAMPLE
    curves = [strand_points(*s[1:]) for s in STRANDS]
    crossings = find_crossings(curves)
    marks = assign_over_under(curves, crossings)
    print(f"{len(crossings)} crossings")

    layers = {"gold": np.zeros((res, res)), "glass": np.zeros((res, res))}
    for k, (material, *_rest) in enumerate(STRANDS):
        stamp(layers[material], curves[k], centerline_lift(SAMPLES, marks[k]), res)
    gold, glass = layers["gold"], layers["glass"]
    visible = np.maximum(gold, glass)
    glass_on_top = glass > gold

    def downsample(a):
        return a.reshape(SIZE, SUPERSAMPLE, SIZE, SUPERSAMPLE, -1).mean(axis=(1, 3))

    def encode(n):
        n = downsample(n)
        n /= np.linalg.norm(n, axis=-1, keepdims=True)
        return np.clip(np.round((n * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint8)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    Image.fromarray(encode(normals_from_height(visible, res)), "RGB").save(OUT_DIR / "normal.png")
    Image.fromarray(encode(normals_from_height(gold, res)), "RGB").save(OUT_DIR / "under_normal.png")
    coverage = np.stack([
        (gold > 0) & ~glass_on_top,
        glass_on_top,
        glass_on_top & (gold > 0),
    ], axis=-1).astype(float)
    objects = np.round(downsample(coverage) * 255.0).astype(np.uint8)
    Image.fromarray(objects, "RGB").save(OUT_DIR / "objects.png")
    print(f"wrote {SIZE}x{SIZE} maps to {OUT_DIR}; max height {visible.max():.4f}")


if __name__ == "__main__":
    main()
