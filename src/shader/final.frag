// Pass 3 (full resolution): reflection, refraction and Fresnel blending.
//
// The camera looks straight down, so the view ray is D = (0, 0, -1).
// Reflection R = reflect(D, N): upward rays see the environment map, downward
// rays hit the table and see the background map from pass 2. Refraction
// bends the ray into the glass sphere and out again (see refractThroughSphere)
// and reads the table below from the background map, or the environment if
// it leaves upward. The glass shows F * reflection + (1 - F) * refraction
// with the exact dielectric Fresnel reflectance F.

uniform sampler2D u_background;
uniform float u_ior;
uniform float u_exposure;
uniform int u_showNormals;

// Exact unpolarized Fresnel reflectance; eta = n_transmitted / n_incident.
float fresnelDielectric(float cosI, float eta) {
  cosI = clamp(cosI, 0.0, 1.0);
  float sin2T = (1.0 - cosI * cosI) / (eta * eta);
  if (sin2T >= 1.0) return 1.0;
  float cosT = sqrt(1.0 - sin2T);
  float rs = (cosI - eta * cosT) / (cosI + eta * cosT);
  float rp = (eta * cosI - cosT) / (eta * cosI + cosT);
  return 0.5 * (rs * rs + rp * rp);
}

// Where a downward ray from P meets the table (z = 0), as background-map uv.
vec2 tableHit(vec3 P, vec3 dir) {
  return clamp(worldToUv(P.xy + dir.xy * (P.z / max(-dir.z, 1e-3))), 0.0, 1.0);
}

vec3 background(vec2 p) {
  return textureLod(u_background, p, 0.0).rgb;
}

// Refraction through a glass sphere resting on the table, from the normal and
// the height field alone. A point on the upper half of a sphere of radius r
// centered at height r has height P.z = r + r N.z, so r = P.z / (1 + N.z) and
// the center is P - r N. The ray enters with T1 = refract(D, N, 1/ior), runs
// along the chord of length -2 r (N . T1) to the exit point, and refracts out
// about the exit normal (by symmetry it always can).
vec3 refractThroughSphere(vec3 P, vec3 N, vec3 D, float ior) {
  vec3 T1 = refract(D, N, 1.0 / ior);
  float r = P.z / max(1.0 + N.z, 1e-3);
  vec3 center = P - r * N;
  vec3 exitPoint = P + T1 * (-2.0 * r * dot(N, T1));
  vec3 exitNormal = normalize(exitPoint - center);
  vec3 T2 = refract(T1, -exitNormal, ior);
  if (dot(T2, T2) == 0.0) T2 = T1;  // only by rounding, at grazing incidence
  // Leaving downward: the table, from the background map. Upward: the sky.
  vec3 table = background(tableHit(exitPoint, T2));
  vec3 sky = envGrad(T2, 4.0) * SKY_STRENGTH * 2.5;
  return mix(table, sky, smoothstep(-0.05, 0.05, T2.z));
}

vec3 acesFilm(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec3 objects = objectsAt(uv);
  if (u_showNormals == 1) {
    outColor = vec4(decodeNormal(uv) * 0.5 + 0.5, 1.0);
    return;
  }

  vec3 N = decodeNormal(uv);
  vec3 P = vec3(uv * vec2(aspect(), 1.0), heightAt(uv));
  const vec3 D = vec3(0.0, 0.0, -1.0);
  float cosV = N.z;

  // Reflection: environment for upward rays, background for downward ones,
  // blended over a narrow band so the horizon line does not alias.
  vec3 R = reflect(D, N);
  vec3 reflected = mix(background(tableHit(P, R)), envGrad(R, 4.0) * SKY_STRENGTH * 2.5,
                       smoothstep(-0.05, 0.05, R.z));

  // Refraction through the glass sphere.
  vec3 refracted = refractThroughSphere(P, N, D, max(u_ior, 1.0)) * vec3(0.96, 0.99, 1.0);

  float F = fresnelDielectric(cosV, max(u_ior, 1.0));
  vec3 glass = F * reflected + (1.0 - F) * refracted;
  vec3 gold = (GOLD_F0 + (1.0 - GOLD_F0) * pow(1.0 - cosV, 5.0)) * reflected;
  // The white sphere is glazed: its diffuse shading plus a faint reflection.
  vec3 base = background(uv);
  vec3 white = base + (0.04 + 0.96 * pow(1.0 - cosV, 5.0)) * reflected;

  float wGlass = objects.g;
  float wGold = objects.b;
  float wWhite = objects.r;
  vec3 color = base * (1.0 - wGlass - wGold - wWhite)
             + white * wWhite + glass * wGlass + gold * wGold;

  color = acesFilm(color * u_exposure);
  // Mark the light's position.
  vec2 d = (uv - worldToUv(u_light.xy)) * vec2(aspect(), 1.0);
  color += vec3(1.0, 0.96, 0.88) * exp(-dot(d, d) * 6000.0);
  outColor = vec4(pow(color, vec3(1.0 / 2.2)), 1.0);
}
