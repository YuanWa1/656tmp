// Pass 2 (full resolution): shade the diffuse surfaces into the background map.
//
// The half-resolution gather is denoised with a joint-bilateral filter: taps
// are weighted by how similar their normal and height are, so shadows stay
// crisp across sphere edges while the static sampling noise averages out.
// The result (table and white sphere, linear HDR) is the background map that
// pass 3 refracts and reflects.

uniform sampler2D u_gather;
uniform vec2 u_gatherSize;

void main() {
  Surface s = receiverAt(uv);
  vec2 texel = 1.0 / u_gatherSize;

  vec4 sum = vec4(0.0);
  float weightSum = 0.0;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      vec2 tapUv = uv + vec2(x, y) * texel;
      Surface t = receiverAt(tapUv);
      float spatial = exp(-0.25 * float(x * x + y * y));
      float normalWeight = pow(max(dot(s.N, t.N), 0.0), 16.0);
      float heightWeight = exp(-abs(s.P.z - t.P.z) * 300.0);
      float w = spatial * normalWeight * heightWeight + 1e-5;
      sum += textureLod(u_gather, tapUv, 0.0) * w;
      weightSum += w;
    }
  }
  vec4 gather = sum / weightSum;

  // Diffuse: albedo/PI * irradiance, and the gather already holds the average
  // radiance (irradiance/PI for cosine-weighted samples).
  float direct = lightIrradiance(s.P, s.N) / PI * gather.a;
  outColor = vec4(s.albedo * (gather.rgb + direct), 1.0);
}
