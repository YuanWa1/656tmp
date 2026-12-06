// Pass 3 (full resolution): the glass. Reflection, refraction, Fresnel blend.
//
// The camera looks straight down, so the view ray is D = (0, 0, -1).
// Reflection R = reflect(D, N) marches the height field like the gold does:
// blocked, it shows the background map where it hit; free and upward, the
// environment map; free and downward, the background map where it meets the
// table. Refraction T = refract(D, N, 1/ior) runs through the glass ribbon to
// what lies beneath it (gold under a crossing, else the table) and reads the
// background map there, attenuated by the glass along that path
// (Beer-Lambert). The glass shows F * reflection + (1 - F) * refraction with
// the exact dielectric Fresnel reflectance F.

uniform sampler2D u_background;
uniform float u_ior;
uniform float u_exposure;
uniform int u_showNormals;

const vec3 D = vec3(0.0, 0.0, -1.0);
const vec3 ABSORPTION = vec3(7.0, 2.0, 1.6);   // per unit path: aqua glass
// Artistic: a faint milky-aqua glow inside the glass, lit by the sky and the
// light, so the ribbons read as glass even over the dark tiles.
const vec3 GLASS_GLOW = vec3(0.05, 0.16, 0.17);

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

vec4 background(vec2 p) {
  return textureLod(u_background, clamp(p, 0.0, 1.0), 0.0);
}

vec3 acesFilm(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  if (u_showNormals == 1) {
    outColor = vec4(decodeNormal(uv) * 0.5 + 0.5, 1.0);
    return;
  }

  vec3 objects = objectsAt(uv);
  vec3 N = decodeNormalFiltered(uv);
  vec3 P = vec3(uv * vec2(aspect(), 1.0), heightAt(uv));
  float ior = max(u_ior, 1.0);
  vec4 base = background(uv);

  // Reflection (envGrad first: it needs uniform control flow).
  vec3 R = reflect(D, N);
  vec3 envReflection = envGrad(R, 4.0, 5.0 * (1.0 - N.z) * (1.0 - N.z));
  vec3 reflected;
  vec2 hitUv;
  vec3 transmission;
  if (marchHeightField(P + N * 0.002, R, 0.3, noise(gl_FragCoord.xy, 3.0), hitUv, transmission)) {
    reflected = background(hitUv).rgb;
  } else if (R.z > 0.0) {
    reflected = envReflection;
  } else {
    reflected = background(worldToUv(P.xy + R.xy * min(P.z / max(-R.z, 1e-3), 0.04))).rgb;
  }
  reflected = reflected * transmission + lightHighlight(P, R) * base.a;

  // Refraction through the ribbon to the layer beneath it.
  vec3 T = refract(D, N, 1.0 / ior);
  float below = objects.b > 0.5 ? P.z * UNDER_HEIGHT : 0.0;
  float path = (P.z - below) / max(-T.z, 1e-3);
  vec3 refracted = background(worldToUv(P.xy + T.xy * path)).rgb * exp(-ABSORPTION * path);

  float F = fresnelDielectric(N.z, ior);
  vec3 glow = GLASS_GLOW * (skyIrradiance(N) / SKY_STRENGTH * 0.3 + lightIrradiance(P, N) / PI * base.a);
  vec3 glass = F * reflected + (1.0 - F) * (refracted + glow);

  vec3 color = mix(base.rgb, glass, objects.g);
  color = acesFilm(color * u_exposure);
  // Mark the light's position.
  vec2 d = (uv - worldToUv(u_light.xy)) * vec2(aspect(), 1.0);
  color += vec3(1.0, 0.96, 0.88) * exp(-dot(d, d) * 6000.0);
  outColor = vec4(pow(color, vec3(1.0 / 2.2)), 1.0);
}
