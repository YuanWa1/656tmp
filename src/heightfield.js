// Recover a height field from the normal map alone (Frankot-Chellappa).
//
// A normal n gives the surface slopes dh/dx = -nx/nz and dh/dy = -ny/nz.
// Frankot-Chellappa finds the height whose gradient is closest to those slopes
// in the least-squares sense, which is a division in the Fourier domain:
//   H(w) = (-i wx P(w) - i wy Q(w)) / (wx^2 + wy^2).
// Shadows and final gathering then march rays over this height field, so the
// scene stays defined by the normal map only.

// In-place iterative radix-2 complex FFT. inverse=true computes the unscaled
// inverse transform.
function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (inverse ? 2 : -2) * Math.PI / len;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k += 1) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

// 2D FFT of an n x n complex image stored row-major.
function fft2(re, im, n, inverse) {
  const rowRe = new Float64Array(n);
  const rowIm = new Float64Array(n);
  for (let y = 0; y < n; y += 1) {
    rowRe.set(re.subarray(y * n, (y + 1) * n));
    rowIm.set(im.subarray(y * n, (y + 1) * n));
    fft(rowRe, rowIm, inverse);
    re.set(rowRe, y * n);
    im.set(rowIm, y * n);
  }
  for (let x = 0; x < n; x += 1) {
    for (let y = 0; y < n; y += 1) {
      rowRe[y] = re[y * n + x];
      rowIm[y] = im[y * n + x];
    }
    fft(rowRe, rowIm, inverse);
    for (let y = 0; y < n; y += 1) {
      re[y * n + x] = rowRe[y];
      im[y * n + x] = rowIm[y];
    }
  }
}

// rgba: Uint8ClampedArray of an n x n normal map, row 0 = top of the image.
// Returns heights (row 0 = top) in image-height units, table at 0.
export function integrateNormals(rgba, n) {
  const pRe = new Float64Array(n * n);
  const pIm = new Float64Array(n * n);
  const qRe = new Float64Array(n * n);
  const qIm = new Float64Array(n * n);
  const flat = [];
  for (let i = 0; i < n * n; i += 1) {
    let nx = rgba[i * 4] / 127.5 - 1;
    let ny = rgba[i * 4 + 1] / 127.5 - 1;
    let nz = rgba[i * 4 + 2] / 127.5 - 1;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    // Silhouettes are nearly vertical: keep the slope finite there.
    const z = Math.max(nz, 0.05);
    // Per-pixel height steps. Image y points up but rows go down, so the
    // row-direction slope flips sign.
    pRe[i] = Math.max(-20, Math.min(20, -nx / z)) / n;
    qRe[i] = Math.max(-20, Math.min(20, ny / z)) / n;
    if (nz > 0.9999) flat.push(i);
  }
  fft2(pRe, pIm, n, false);
  fft2(qRe, qIm, n, false);

  const hRe = new Float64Array(n * n);
  const hIm = new Float64Array(n * n);
  for (let ky = 0; ky < n; ky += 1) {
    const wy = 2 * Math.PI * (ky <= n / 2 ? ky : ky - n) / n;
    for (let kx = 0; kx < n; kx += 1) {
      const wx = 2 * Math.PI * (kx <= n / 2 ? kx : kx - n) / n;
      const den = wx * wx + wy * wy;
      const i = ky * n + kx;
      if (den === 0) continue;
      // (-i wx P - i wy Q) / den, with -i (a + ib) = b - ia.
      hRe[i] = (wx * pIm[i] + wy * qIm[i]) / den;
      hIm[i] = -(wx * pRe[i] + wy * qRe[i]) / den;
    }
  }
  fft2(hRe, hIm, n, true);

  // The integral is defined up to a constant: put the flat table at 0. Flat
  // texels are mostly table (sphere tops are a handful of pixels), so the
  // median picks the table level.
  const heights = new Float32Array(n * n);
  for (let i = 0; i < n * n; i += 1) heights[i] = hRe[i] / (n * n);
  const flatHeights = Float32Array.from(flat, (i) => heights[i]).sort();
  const table = flatHeights.length ? flatHeights[flatHeights.length >> 1] : 0;
  for (let i = 0; i < n * n; i += 1) heights[i] = Math.max(heights[i] - table, 0);

  liftOntoTable(heights, n);
  let maxHeight = 0;
  for (let i = 0; i < n * n; i += 1) maxHeight = Math.max(maxHeight, heights[i]);
  return { heights, maxHeight };
}

// Seen from above, a sphere's upper half has exactly the same normals as a
// dome sitting on the table, so integration returns domes of height ~r. We
// assume each object is a whole sphere resting on the table: every connected
// raised region is lifted by its own peak height (~r), putting its equator,
// the silhouette, at height r and its top at 2r. Everything below the height
// field counts as solid, so the sphere becomes the column under its upper half.
function liftOntoTable(heights, n) {
  const threshold = 1e-3;
  const label = new Int32Array(n * n).fill(-1);
  const stack = [];
  const peaks = [];
  for (let start = 0; start < n * n; start += 1) {
    if (label[start] !== -1 || heights[start] <= threshold) continue;
    const id = peaks.length;
    let peak = 0;
    label[start] = id;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop();
      peak = Math.max(peak, heights[i]);
      const x = i % n;
      const neighbors = [x > 0 ? i - 1 : -1, x < n - 1 ? i + 1 : -1, i - n, i + n];
      for (const j of neighbors) {
        if (j < 0 || j >= n * n || label[j] !== -1 || heights[j] <= threshold) continue;
        label[j] = id;
        stack.push(j);
      }
    }
    peaks.push(peak);
  }
  for (let i = 0; i < n * n; i += 1) {
    if (label[i] !== -1) heights[i] += peaks[label[i]];
  }
}

// Decode the normal map's raw bytes (no color management) and integrate it.
export async function loadHeightField(gl, url, size = 1024) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to load ${url}: ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob(), {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
    resizeWidth: size,
    resizeHeight: size,
    resizeQuality: "high",
  });
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const { data } = ctx.getImageData(0, 0, size, size);
  const { heights, maxHeight } = integrateNormals(data, size);

  // Flip rows so row 0 of the image (top) lands at v = 1, matching uv.
  const flipped = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    flipped.set(heights.subarray(y * size, (y + 1) * size), (size - 1 - y) * size);
  }
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  // R16F is filterable in WebGL2 (R32F is not without an extension).
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, size, size, 0, gl.RED, gl.FLOAT, flipped);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return { texture, maxHeight };
}
