// Pass 2 (full resolution): shade the opaque surfaces into the background map.
//
// The half-resolution gather is denoised with a joint-bilateral filter: taps
// are weighted by how similar their normal and height are, so shadows stay
// crisp along ribbon edges while the static sampling noise averages out.
//
// Table: diffuse, albedo * (gathered radiance + direct light * visibility).
// Gold:  a mirror. Upward reflections read the environment map, downward ones
//        the table. Final gathering measured how much sky the gold point sees;
//        that local occlusion darkens the reflection in the crevices and under
//        crossings. Plus the light's highlight, shadowed by the same visibility.
// Gold edges are blended with the table by their coverage (anti-aliasing).
// The result (linear HDR, alpha = light visibility) is the background map
// that pass 3 refracts through the glass.

uniform sampler2D u_gather;
uniform sampler2D u_gatherVisibility;
uniform vec2 u_gatherSize;

const vec3 D = vec3(0.0, 0.0, -1.0);  // view ray: straight down

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Table radiance beside a ribbon, as gold sees it reflected downward. The
// raw gather there is unfiltered noise, so use a smooth estimate: open sky
// plus unshadowed direct light. The curved metal squeezes this reflection into
// a thin band anyway.
vec3 tableRadianceAt(vec2 p) {
  vec2 xy = p * vec2(aspect(), 1.0);
  vec3 P = vec3(xy, 0.0);
  return tableAlbedo(xy) * (u_skyIrradiance * SKY_STRENGTH + lightIrradiance(P, vec3(0.0, 0.0, 1.0)) / PI);
}

void main() {
  Surface s = receiverAt(uv);
  vec2 texel = 1.0 / u_gatherSize;

  vec3 gatherSum = vec3(0.0);
  vec3 visSum = vec3(0.0);
  float weightSum = 0.0;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      vec2 tapUv = uv + vec2(x, y) * texel;
      Surface t = receiverAt(tapUv);
      float spatial = exp(-0.25 * float(x * x + y * y));
      // Flat table: keep edges sharp. Curved gold: neighbours' normals differ
      // a lot, and a strict weight would collapse to nearest-neighbour blocks.
      float normalWeight = pow(max(dot(s.N, t.N), 0.0), s.kind == KIND_GOLD ? 3.0 : 32.0);
      float heightWeight = exp(-abs(s.P.z - t.P.z) * 600.0);
      float kindWeight = s.kind == t.kind ? 1.0 : 0.02;
      float w = spatial * normalWeight * heightWeight * kindWeight + 1e-6;
      gatherSum += textureLod(u_gather, tapUv, 0.0).rgb * w;
      visSum += textureLod(u_gatherVisibility, tapUv, 0.0).rgb * w;
      weightSum += w;
    }
  }
  vec3 gathered = gatherSum / weightSum;
  vec3 visibility = visSum / weightSum;

  // Table under this pixel.
  vec2 xy = uv * vec2(aspect(), 1.0);
  vec3 tableP = vec3(xy, 0.0);
  vec3 table = tableAlbedo(xy) * (gathered + lightIrradiance(tableP, vec3(0.0, 0.0, 1.0)) / PI * visibility);

  // Gold at this pixel: visible, or under a glass crossing.
  vec3 objects = objectsAt(uv);
  bool underGlass = kindAt(uv) == KIND_GLASS;
  vec3 N = underGlass ? decodeUnderNormal(uv) : decodeNormal(uv);
  vec3 P = vec3(xy, heightAt(uv) * (underGlass ? UNDER_HEIGHT : 1.0));
  vec3 R = reflect(D, N);
  // Downward reflections see the table right beside the ribbon.
  float reach = min(P.z / max(-R.z, 1e-3), 0.04);
  vec3 reflected = mix(tableRadianceAt(clamp(worldToUv(P.xy + R.xy * reach), 0.0, 1.0)),
                       envGrad(R, 4.0, 5.0 * (1.0 - N.z) * (1.0 - N.z)), smoothstep(-0.1, 0.15, R.z));
  // Local occlusion of the reflection: the share of open sky the gather saw.
  float openness = clamp(luminance(gathered) / max(luminance(skyIrradiance(N)), 1e-4), 0.0, 1.0);
  float cosV = max(N.z, 0.0);
  vec3 fresnel = GOLD_F0 + (1.0 - GOLD_F0) * pow(1.0 - cosV, 5.0);
  vec3 gold = fresnel * (reflected * mix(0.2, 1.0, openness) + lightHighlight(P, R) * visibility);

  // Edge pixels barely covered by gold still have upward normals and would
  // reflect bright sky; ease them in so they do not sparkle around the ribbon.
  float goldCoverage = underGlass ? objects.b : objects.r;
  vec3 color = mix(table, gold, smoothstep(0.3, 0.85, goldCoverage));
  outColor = vec4(color, luminance(visibility));
}
