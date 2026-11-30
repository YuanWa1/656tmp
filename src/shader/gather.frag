// Pass 1 (half resolution): final gathering at each diffuse receiver.
//
// rgb = average incoming radiance over the cosine-weighted hemisphere around
//       the normal. Each gather ray marches the height field. If it hits
//       another surface it brings back that surface's own light (one bounce,
//       so colors bleed); the sky it blocked is the local, ambient shadow. If
//       it escapes it counts as open sky, weighted by the sky irradiance for
//       this normal from the irradiance map. Using the irradiance instead of
//       the radiance along each ray keeps the very bright sun in the panorama
//       from turning into sparkling noise.
// a   = visibility of the spherical light, from rays to points spread over it:
//       the soft direct shadow.

const int GATHER_DIRS = 14;
const int LIGHT_SAMPLES = 8;
const float GOLDEN_ANGLE = 2.39996323;

// Radiance leaving a surface hit by a gather ray, toward that ray.
vec3 hitRadiance(vec2 p, vec3 w) {
  int kind = kindAt(p);
  vec3 N = decodeNormal(p);
  vec3 P = vec3(p * vec2(aspect(), 1.0), heightAt(p));
  if (kind == KIND_GOLD) {
    return GOLD_F0 * skyIrradiance(reflect(w, N));
  }
  vec3 albedo = kind == KIND_WHITE ? WHITE_ALBEDO : tableAlbedo(P.xy);
  // Unshadowed direct light plus sky: one bounce is enough for color bleeding.
  return albedo * (lightIrradiance(P, N) / PI + u_skyIrradiance * SKY_STRENGTH);
}

void main() {
  Surface s = receiverAt(uv);
  vec2 pixel = gl_FragCoord.xy;
  float rotation = 2.0 * PI * noise(pixel, 0.0);
  float jitter = noise(pixel, 1.0);

  // Tangent frame around the normal.
  vec3 helper = abs(s.N.z) < 0.999 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
  vec3 T = normalize(cross(helper, s.N));
  vec3 B = cross(s.N, T);
  vec3 origin = s.P + s.N * 0.004;

  // Gather: a golden-angle spiral is an even cosine-weighted set of
  // directions; the static per-pixel rotation decorrelates neighbors.
  vec3 gathered = vec3(0.0);
  vec3 openSky = skyIrradiance(s.N);
  for (int i = 0; i < GATHER_DIRS; i++) {
    float r = sqrt((float(i) + 0.5) / float(GATHER_DIRS));
    float phi = float(i) * GOLDEN_ANGLE + rotation;
    vec3 w = normalize(T * (r * cos(phi)) + B * (r * sin(phi)) + s.N * sqrt(1.0 - r * r));
    vec2 hitUv;
    float transmission;
    if (marchHeightField(origin, w, 0.45, jitter, hitUv, transmission)) {
      gathered += hitRadiance(hitUv, w) * transmission;
    } else {
      gathered += openSky * transmission;
    }
  }
  gathered /= float(GATHER_DIRS);

  // Soft shadow: rays toward points spread over the light's disk as seen from
  // the receiver. The glass sphere lets most of the light through.
  vec3 toLight = u_light - s.P;
  float dist = length(toLight);
  vec3 Lz = toLight / dist;
  vec3 Lx = normalize(cross(abs(Lz.z) < 0.999 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0), Lz));
  vec3 Ly = cross(Lz, Lx);
  float visibility = 0.0;
  for (int j = 0; j < LIGHT_SAMPLES; j++) {
    float r = u_lightRadius * sqrt((float(j) + 0.5) / float(LIGHT_SAMPLES));
    float phi = float(j) * GOLDEN_ANGLE + rotation;
    vec3 target = u_light + Lx * (r * cos(phi)) + Ly * (r * sin(phi));
    vec3 d = target - origin;
    float len = length(d);
    vec2 hitUv;
    float transmission;
    if (!marchHeightField(origin, d / len, len, jitter, hitUv, transmission)) {
      visibility += transmission;
    }
  }
  visibility /= float(LIGHT_SAMPLES);

  outColor = vec4(gathered, visibility);
}
