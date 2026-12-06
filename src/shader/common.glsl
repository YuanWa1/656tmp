#version 300 es
precision highp float;
precision highp int;

// Shared by gather.frag, shade.frag and final.frag (concatenated in main.js).
//
// The scene is a relief of gold and glass ribbons woven over a tiled table,
// seen from straight above. There is no geometry: every pass reads
//   u_normalMap    normal of the visible surface (the description of the scene)
//   u_underNormal  normal of the gold layer, for gold seen through glass
//   u_height       a height field integrated from u_normalMap on load
//   u_objects      R gold visible, G glass visible, B gold under that glass
// Image space is the table plane: x right (scaled by the aspect ratio),
// y up the image, z up out of the table toward the viewer.

in vec2 uv;
layout(location = 0) out vec4 outColor;

uniform vec2 u_resolution;
uniform sampler2D u_normalMap;
uniform sampler2D u_underNormal;
uniform sampler2D u_height;
uniform sampler2D u_objects;
uniform float u_maxHeight;
uniform vec3 u_light;            // point light center, world space
uniform float u_lightRadius;     // spherical light radius (soft shadows)
uniform float u_lightPower;
uniform sampler2D u_env;         // equirectangular HDR, mipmapped; row 0 = up
uniform float u_envWidth;
uniform float u_envMaxLod;
uniform mat3 u_envRotation;      // world -> environment rotation
uniform sampler2D u_irradiance;  // cosine-convolved env / PI, same layout
uniform vec3 u_skyIrradiance;    // irradiance/PI of the sky on an upward surface

const float PI = 3.14159265359;
const float SKY_STRENGTH = 0.16;
const int KIND_TABLE = 0;
const int KIND_GOLD = 1;
const int KIND_GLASS = 2;
const vec3 GOLD_F0 = vec3(1.00, 0.78, 0.34);
// Light passing through a glass ribbon, tinted like the glass itself.
const vec3 GLASS_TRANSMISSION = vec3(0.62, 0.86, 0.88);
// Gold under glass sits lower than the glass surface above it.
const float UNDER_HEIGHT = 0.5;

float aspect() {
  return u_resolution.x / max(u_resolution.y, 1.0);
}

vec2 worldToUv(vec2 xy) {
  return xy / vec2(aspect(), 1.0);
}

// ---------------------------------------------------------------------------
// Normal maps, height field, objects

vec3 decode(vec3 rgb) {
  vec3 n = rgb * 2.0 - 1.0;
  float len = length(n);
  // Filtering shortens the vector; renormalize. Degenerate texels face up.
  return len > 1e-4 ? n / len : vec3(0.0, 0.0, 1.0);
}

vec3 decodeNormal(vec2 p) {
  return decode(textureLod(u_normalMap, p, 0.0).rgb);
}

// The pixel's own normal, filtered to the screen footprint through the
// mipmaps (the 1024 map is usually shown smaller). Uniform control flow only.
vec3 decodeNormalFiltered(vec2 p) {
  return decode(texture(u_normalMap, p).rgb);
}

vec3 decodeUnderNormal(vec2 p) {
  return decode(textureLod(u_underNormal, p, 0.0).rgb);
}

float heightAt(vec2 p) {
  return textureLod(u_height, p, 0.0).r;
}

vec3 objectsAt(vec2 p) {
  return textureLod(u_objects, p, 0.0).rgb;
}

int kindAt(vec2 p) {
  vec3 o = objectsAt(p);
  if (max(o.r, o.g) < 0.5) return KIND_TABLE;
  return o.r > o.g ? KIND_GOLD : KIND_GLASS;
}

// Zellige-style tiles: an eight-pointed star (two overlapping squares) in
// every cell, muted teal on deep indigo, with fine brass outlines.
vec3 tableAlbedo(vec2 xy) {
  vec2 f = fract(xy * 8.0) - 0.5;
  vec2 a = abs(f);
  float square = max(a.x, a.y) - 0.27;
  float diamond = (a.x + a.y) * 0.70710678 - 0.27;
  float star = min(square, diamond);
  float outline = 1.0 - smoothstep(0.006, 0.016, abs(star));
  float corner = length(a - 0.5) - 0.09;    // small rosette where cells meet
  vec3 color = star < 0.0 ? vec3(0.022, 0.095, 0.11) : vec3(0.016, 0.02, 0.05);
  color = corner < 0.0 ? vec3(0.11, 0.035, 0.022) : color;
  outline = max(outline, 1.0 - smoothstep(0.006, 0.016, abs(corner)));
  return mix(color, vec3(0.40, 0.33, 0.20), outline);
}

struct Surface {
  vec3 P;
  vec3 N;
  vec3 albedo;
  int kind;   // KIND_TABLE or KIND_GOLD: the opaque surface that gets lit
};

// The opaque surface at a pixel: what final gathering lights and what the
// background map shows. Under glass it is the gold beneath, or the table.
Surface receiverAt(vec2 p) {
  Surface s;
  vec3 o = objectsAt(p);
  vec2 xy = p * vec2(aspect(), 1.0);
  int kind = kindAt(p);
  if (kind == KIND_GOLD) {
    s.kind = KIND_GOLD;
    s.P = vec3(xy, heightAt(p));
    s.N = decodeNormal(p);
    s.albedo = GOLD_F0;
  } else if (kind == KIND_GLASS && o.b > 0.5) {
    s.kind = KIND_GOLD;
    s.P = vec3(xy, heightAt(p) * UNDER_HEIGHT);
    s.N = decodeUnderNormal(p);
    s.albedo = GOLD_F0;
  } else {
    s.kind = KIND_TABLE;
    s.P = vec3(xy, 0.0);
    s.N = vec3(0.0, 0.0, 1.0);
    s.albedo = tableAlbedo(xy);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Height-field ray marching
//
// Marches o + t w over the height field; everything below it is solid. Returns
// true at the first sample under an opaque surface and reports where. Glass
// does not stop the ray: it tints `transmission` (once). Steps are packed near
// the origin (contact shadows) and jittered by a static per-pixel offset, so
// the result never shimmers frame to frame.

const int MARCH_STEPS = 32;

bool marchHeightField(vec3 o, vec3 w, float maxDist, float jitter, out vec2 hitUv,
                      out vec3 transmission) {
  hitUv = vec2(0.0);
  transmission = vec3(1.0);
  // Above u_maxHeight nothing can block the ray, so stop there.
  float tEnd = maxDist;
  if (w.z > 1e-4) tEnd = min(tEnd, (u_maxHeight - o.z) / w.z);
  if (tEnd <= 0.0) return false;
  bool inGlass = false;
  for (int i = 0; i < MARCH_STEPS; i++) {
    float s = (float(i) + jitter) / float(MARCH_STEPS);
    float t = tEnd * s * s + 0.0015;
    vec3 q = o + w * t;
    vec2 p = worldToUv(q.xy);
    if (any(lessThan(p, vec2(0.0))) || any(greaterThan(p, vec2(1.0)))) return false;
    if (q.z < heightAt(p) - 0.0008) {
      // Inside a glass ribbon (above the gold, if a crossing puts gold under it).
      bool goldBelow = objectsAt(p).b > 0.5 && q.z < heightAt(p) * UNDER_HEIGHT;
      if (kindAt(p) == KIND_GLASS && !goldBelow) {
        if (!inGlass) transmission *= GLASS_TRANSMISSION;
        inGlass = true;
        continue;
      }
      hitUv = p;
      return true;
    }
    inGlass = false;
  }
  return false;
}

// Static screen-space noise (interleaved gradient noise): fixed per pixel.
float noise(vec2 pixel, float seed) {
  return fract(52.9829189 * fract(dot(pixel + seed * 7.13, vec2(0.06711056, 0.00583715))));
}

// ---------------------------------------------------------------------------
// Light and environment

// Irradiance from the point light, unshadowed.
float lightIrradiance(vec3 P, vec3 N) {
  vec3 toLight = u_light - P;
  float d2 = max(dot(toLight, toLight), 0.01);
  return u_lightPower * max(dot(N, toLight * inversesqrt(d2)), 0.0) / d2;
}

// Highlight of the spherical light on a polished surface: a smooth, energy-
// normalized Phong lobe around the mirror direction R. Its exponent follows
// the light's angular size, so a bigger or nearer light gives a broader,
// dimmer highlight. A smooth lobe stays stable on tight curves, where a hard-
// edged disc would break into aliased sparks.
float lightHighlight(vec3 P, vec3 R) {
  vec3 toLight = u_light - P;
  float d2 = max(dot(toLight, toLight), 0.01);
  float cosAngle = max(dot(R, toLight * inversesqrt(d2)), 0.0);
  float angularRadius = u_lightRadius * inversesqrt(d2);
  float exponent = clamp(2.0 / (angularRadius * angularRadius), 20.0, 3000.0);
  return pow(cosAngle, exponent) * (exponent + 2.0) / (2.0 * PI) * u_lightPower / d2 * 0.05;
}

vec2 directionToEquirect(vec3 d) {
  float u = atan(d.x, -d.z) * (0.5 / PI) + 0.5;
  float v = acos(clamp(d.y, -1.0, 1.0)) / PI;
  return vec2(u, v);
}

// World z is up; the panorama's +Y is up.
vec3 worldToEnv(vec3 w) {
  return u_envRotation * vec3(w.x, w.z, -w.y);
}

// Sky irradiance/PI arriving at a surface facing N (precomputed on load).
vec3 skyIrradiance(vec3 N) {
  return textureLod(u_irradiance, directionToEquirect(worldToEnv(N)), 0.0).rgb * SKY_STRENGTH;
}

// Environment radiance with the mip level from seam-aware screen derivatives,
// capped at maxGradLod (silhouettes would otherwise pick a near-1x1 mip) and
// at least minLod. The result is clamped: near a ribbon's edge the reflected
// direction sweeps fast, and the panorama's sun (tens of thousands) would
// otherwise light single pixels as sparks. Call only in uniform control flow.
vec3 envGrad(vec3 w, float maxGradLod, float minLod) {
  vec2 uvA = directionToEquirect(worldToEnv(w));
  vec2 uvB = vec2(fract(uvA.x + 0.5) - 0.5, uvA.y);
  vec2 dxA = dFdx(uvA), dyA = dFdy(uvA);
  vec2 dxB = dFdx(uvB), dyB = dFdy(uvB);
  vec2 dx = vec2(abs(dxA.x) < abs(dxB.x) ? dxA.x : dxB.x, dxA.y);
  vec2 dy = vec2(abs(dyA.x) < abs(dyB.x) ? dyA.x : dyB.x, dyA.y);
  vec2 texels = vec2(u_envWidth, u_envWidth * 0.5);
  float footprint = max(dot(dx * texels, dx * texels), dot(dy * texels, dy * texels));
  float lod = max(clamp(0.5 * log2(max(footprint, 1e-8)), 0.0, maxGradLod), minLod);
  return min(textureLod(u_env, uvA, lod).rgb, vec3(6.0)) * SKY_STRENGTH * 1.6;
}
