#version 300 es
precision highp float;
precision highp int;

// Shared by gather.frag, shade.frag and final.frag (concatenated in main.js).
//
// The scene is a table seen from straight above with three spheres resting on
// it. There is no geometry: every pass reads
//   u_normalMap  the normal map (the only description of the surface)
//   u_height     a height field integrated from that normal map on load
//   u_objects    which sphere covers a pixel (R white, G glass, B gold)
// Image space is the ground plane: x right (scaled by the aspect ratio),
// y up the image, z up out of the table toward the viewer.

in vec2 uv;
out vec4 outColor;

uniform vec2 u_resolution;
uniform sampler2D u_normalMap;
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
const float SKY_STRENGTH = 0.3;
const int KIND_TABLE = 0;
const int KIND_WHITE = 1;
const int KIND_GLASS = 2;
const int KIND_GOLD = 3;
const vec3 WHITE_ALBEDO = vec3(0.80, 0.79, 0.77);
const vec3 GOLD_F0 = vec3(1.00, 0.78, 0.34);
const float GLASS_TRANSMISSION = 0.75;

float aspect() {
  return u_resolution.x / max(u_resolution.y, 1.0);
}

vec2 worldToUv(vec2 xy) {
  return xy / vec2(aspect(), 1.0);
}

// ---------------------------------------------------------------------------
// Normal map, height field, objects

vec3 decodeNormal(vec2 p) {
  vec3 n = textureLod(u_normalMap, p, 0.0).rgb * 2.0 - 1.0;
  float len = length(n);
  // Filtering shortens the vector; renormalize. Degenerate texels face up.
  return len > 1e-4 ? n / len : vec3(0.0, 0.0, 1.0);
}

float heightAt(vec2 p) {
  return textureLod(u_height, p, 0.0).r;
}

vec3 objectsAt(vec2 p) {
  return textureLod(u_objects, p, 0.0).rgb;
}

int kindAt(vec2 p) {
  vec3 o = objectsAt(p);
  float m = max(o.r, max(o.g, o.b));
  if (m < 0.5) return KIND_TABLE;
  return o.r == m ? KIND_WHITE : (o.g == m ? KIND_GLASS : KIND_GOLD);
}

// Soft two-tone tiles with thin grout, in linear color.
vec3 tableAlbedo(vec2 xy) {
  vec2 cell = xy * 12.0;
  vec2 f = fract(cell);
  float grout = smoothstep(0.0, 0.035, min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y)));
  float checker = mod(floor(cell.x) + floor(cell.y), 2.0);
  vec3 tile = mix(vec3(0.78, 0.73, 0.64), vec3(0.42, 0.52, 0.60), checker);
  return mix(vec3(0.22, 0.21, 0.20), tile, grout);
}

struct Surface {
  vec3 P;
  vec3 N;
  vec3 albedo;
  int kind;
};

// The diffuse surface at a pixel. Under the glass and gold spheres this is the
// table beneath them: that is what refraction and downward reflections see.
Surface receiverAt(vec2 p) {
  Surface s;
  s.kind = kindAt(p);
  vec2 xy = p * vec2(aspect(), 1.0);
  if (s.kind == KIND_WHITE) {
    s.P = vec3(xy, heightAt(p));
    s.N = decodeNormal(p);
    s.albedo = WHITE_ALBEDO;
  } else {
    s.P = vec3(xy, 0.0);
    s.N = vec3(0.0, 0.0, 1.0);
    s.albedo = tableAlbedo(xy);
    s.kind = KIND_TABLE;
  }
  return s;
}

// ---------------------------------------------------------------------------
// Height-field ray marching
//
// Marches o + t w over the height field. Everything below the height field is
// solid. Returns true at the first sample under an opaque surface and reports
// where. The glass sphere does not stop the ray: passing through it only
// scales `transmission` (once). Steps are packed near the origin (contact
// shadows) and jittered by a static per-pixel offset, so the result never
// shimmers frame to frame.

const int MARCH_STEPS = 24;

bool marchHeightField(vec3 o, vec3 w, float maxDist, float jitter, out vec2 hitUv,
                      out float transmission) {
  hitUv = vec2(0.0);
  transmission = 1.0;
  // Above u_maxHeight nothing can block the ray, so stop there.
  float tEnd = maxDist;
  if (w.z > 1e-4) tEnd = min(tEnd, (u_maxHeight - o.z) / w.z);
  if (tEnd <= 0.0) return false;
  for (int i = 0; i < MARCH_STEPS; i++) {
    float s = (float(i) + jitter) / float(MARCH_STEPS);
    float t = tEnd * s * s + 0.002;
    vec3 q = o + w * t;
    vec2 p = worldToUv(q.xy);
    if (any(lessThan(p, vec2(0.0))) || any(greaterThan(p, vec2(1.0)))) return false;
    if (q.z < heightAt(p) - 0.002) {
      if (kindAt(p) == KIND_GLASS) {
        transmission = GLASS_TRANSMISSION;
        continue;
      }
      hitUv = p;
      return true;
    }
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
// capped at maxGradLod (silhouettes would otherwise pick a near-1x1 mip).
// Call only in uniform control flow.
vec3 envGrad(vec3 w, float maxGradLod) {
  vec2 uvA = directionToEquirect(worldToEnv(w));
  vec2 uvB = vec2(fract(uvA.x + 0.5) - 0.5, uvA.y);
  vec2 dxA = dFdx(uvA), dyA = dFdy(uvA);
  vec2 dxB = dFdx(uvB), dyB = dFdy(uvB);
  vec2 dx = vec2(abs(dxA.x) < abs(dxB.x) ? dxA.x : dxB.x, dxA.y);
  vec2 dy = vec2(abs(dyA.x) < abs(dyB.x) ? dyA.x : dyB.x, dyA.y);
  vec2 texels = vec2(u_envWidth, u_envWidth * 0.5);
  float footprint = max(dot(dx * texels, dx * texels), dot(dy * texels, dy * texels));
  float lod = clamp(0.5 * log2(max(footprint, 1e-8)), 0.0, maxGradLod);
  return textureLod(u_env, uvA, lod).rgb;
}
