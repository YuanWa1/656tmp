import "./style.css";

import vertexShaderSource from "./shader/basic.vert?raw";
import commonSource from "./shader/common.glsl?raw";
import gatherSource from "./shader/gather.frag?raw";
import shadeSource from "./shader/shade.frag?raw";
import finalSource from "./shader/final.frag?raw";

import { render } from "./renderer.js";
import { compileShader, createTexture2D, linkProgram } from "./webgl-utils.js";
import { loadEnvironment } from "./hdr-loader.js";
import { loadHeightField } from "./heightfield.js";

const BASE = import.meta.env.BASE_URL;
// CC0 panorama from Poly Haven (via the three.js examples).
const ENV_URL = `${BASE}envmap/san_giuseppe_bridge_2k.hdr`;
const ENV_YAW = 2.2;
const EXPOSURE = 1.4;
const LIGHT_POWER = 0.6;

function initGL() {
  const canvas = document.querySelector("#glcanvas");
  if (!canvas) throw new Error("Canvas element #glcanvas was not found.");
  const gl = canvas.getContext("webgl2");
  if (!gl) throw new Error("WebGL2 is not supported in this browser.");
  return { canvas, gl };
}

function createFullscreenQuad(gl, program) {
  const positionLocation = gl.getAttribLocation(program, "a_position");
  const vbo = gl.createBuffer();
  const vao = gl.createVertexArray();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, -1, -1, 1, -1, 1, 1]), gl.STATIC_DRAW);
  gl.bindVertexArray(vao);
  gl.enableVertexAttribArray(positionLocation);
  gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  return { vao, vbo, count: 6 };
}

function createColorTexture(gl, width, height) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
}

// Linear RGBA16F render target with `count` color attachments (needs
// EXT_color_buffer_float).
function createTarget(gl, width, height, count = 1) {
  const textures = Array.from({ length: count }, () => createColorTexture(gl, width, height));
  const framebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  textures.forEach((texture, i) => {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, texture, 0);
  });
  gl.drawBuffers(textures.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error("Render target is incomplete.");
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { textures, texture: textures[0], framebuffer, width, height };
}

function deleteTarget(gl, target) {
  if (!target) return;
  gl.deleteFramebuffer(target.framebuffer);
  target.textures.forEach((texture) => gl.deleteTexture(texture));
}

async function loadImage(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to load ${url}: ${response.status}`);
  // Flip so row 0 of the PNG (top) lands at v = 1, matching uv in basic.vert.
  // No premultiply / color conversion: these maps store data, not color.
  return createImageBitmap(await response.blob(), {
    imageOrientation: "flipY",
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
}

function bindControls() {
  const read = (id) => document.getElementById(id);
  const params = { lightHeight: 0.25, lightRadius: 0.03, ior: 1.5, orbit: false, showNormals: false };
  for (const [id, key] of [["light-height", "lightHeight"], ["light-size", "lightRadius"], ["ior", "ior"]]) {
    const input = read(id);
    const output = read(`${id}-out`);
    const sync = () => {
      params[key] = Number(input.value);
      output.textContent = params[key].toFixed(2);
    };
    input.addEventListener("input", sync);
    sync();
  }
  for (const [id, key] of [["orbit", "orbit"], ["show-normals", "showNormals"]]) {
    const input = read(id);
    input.addEventListener("change", () => { params[key] = input.checked; });
  }
  return params;
}

// Column-major rotation about the panorama's vertical axis.
function yawMatrix(yaw) {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return new Float32Array([c, 0, -s, 0, 1, 0, s, 0, c]);
}

function resizeCanvasToDisplaySize(canvas) {
  const pixelRatio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.floor(canvas.clientWidth * pixelRatio));
  const height = Math.max(1, Math.floor(canvas.clientHeight * pixelRatio));
  if (canvas.width === width && canvas.height === height) return false;
  canvas.width = width;
  canvas.height = height;
  return true;
}

async function main() {
  const { canvas, gl } = initGL();
  if (!gl.getExtension("EXT_color_buffer_float")) {
    throw new Error("EXT_color_buffer_float is required.");
  }

  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertexShaderSource);
  const program = (source) => {
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, `${commonSource}\n${source}`);
    const material = linkProgram(gl, vertexShader, fragment);
    gl.deleteShader(fragment);
    return material;
  };
  const gatherMaterial = program(gatherSource);
  const shadeMaterial = program(shadeSource);
  const finalMaterial = program(finalSource);
  gl.deleteShader(vertexShader);

  const [normalImage, underImage, objectsImage, heightField, environment] = await Promise.all([
    loadImage(`${BASE}normalmap/normal.png`),
    loadImage(`${BASE}normalmap/under_normal.png`),
    loadImage(`${BASE}normalmap/objects.png`),
    loadHeightField(gl, `${BASE}normalmap/normal.png`),
    loadEnvironment(gl, ENV_URL),
  ]);
  const mapOptions = { generateMipmaps: false, isLinear: true };
  // The visible normal map is mipmapped: it is usually drawn smaller than
  // 1024 pixels, and unfiltered minification would alias the thin ribbons.
  const normalMap = createTexture2D(gl, normalImage, { ...mapOptions, generateMipmaps: true });
  const underNormalMap = createTexture2D(gl, underImage, mapOptions);
  const objectsMap = createTexture2D(gl, objectsImage, mapOptions);

  const params = bindControls();
  const geometry = createFullscreenQuad(gl, finalMaterial.program);

  // Light position in uv space, eased toward the mouse.
  const lightTarget = [0.2, 0.8];
  const light = [0.2, 0.8];
  canvas.addEventListener("mousemove", (event) => {
    const rect = canvas.getBoundingClientRect();
    lightTarget[0] = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
    lightTarget[1] = Math.min(Math.max(1 - (event.clientY - rect.top) / rect.height, 0), 1);
  });

  let gatherTarget = null;
  let backgroundTarget = null;
  let previousTime = performance.now();
  const startTime = previousTime;

  function frame(now) {
    const deltaSeconds = Math.min(Math.max((now - previousTime) * 0.001, 0), 0.05);
    previousTime = now;
    if (resizeCanvasToDisplaySize(canvas) || !gatherTarget) {
      deleteTarget(gl, gatherTarget);
      deleteTarget(gl, backgroundTarget);
      // Final gathering is the expensive pass: run it at half resolution.
      gatherTarget = createTarget(gl, Math.ceil(canvas.width / 2), Math.ceil(canvas.height / 2), 2);
      backgroundTarget = createTarget(gl, canvas.width, canvas.height);
    }

    if (params.orbit) {
      const angle = (now - startTime) * 0.0005;
      lightTarget[0] = 0.5 + 0.38 * Math.cos(angle);
      lightTarget[1] = 0.5 + 0.38 * Math.sin(angle);
    }
    const k = 1 - Math.exp(-deltaSeconds * 12);
    light[0] += (lightTarget[0] - light[0]) * k;
    light[1] += (lightTarget[1] - light[1]) * k;
    const aspect = canvas.width / canvas.height;

    const common = {
      u_resolution: { type: "2f", value: [canvas.width, canvas.height] },
      u_normalMap: { type: "1i", value: 0 },
      u_height: { type: "1i", value: 1 },
      u_objects: { type: "1i", value: 2 },
      u_underNormal: { type: "1i", value: 5 },
      u_env: { type: "1i", value: 3 },
      u_irradiance: { type: "1i", value: 4 },
      u_maxHeight: { type: "1f", value: heightField.maxHeight },
      u_light: { type: "3f", value: [light[0] * aspect, light[1], params.lightHeight] },
      u_lightRadius: { type: "1f", value: params.lightRadius },
      u_lightPower: { type: "1f", value: LIGHT_POWER },
      u_envWidth: { type: "1f", value: environment.width },
      u_envMaxLod: { type: "1f", value: environment.maxLod },
      u_envRotation: { type: "mat3", value: yawMatrix(ENV_YAW) },
      u_skyIrradiance: { type: "3f", value: environment.up },
    };
    const textures = [
      { handle: normalMap },
      { handle: heightField.texture },
      { handle: objectsMap },
      { handle: environment.radiance },
      { handle: environment.irradiance },
      { handle: underNormalMap },
    ];

    // 1. Final gathering + soft shadow visibility (half resolution).
    render(gl, geometry, gatherMaterial, common, textures, {
      framebuffer: gatherTarget.framebuffer,
      width: gatherTarget.width,
      height: gatherTarget.height,
    });

    // 2. Denoise and shade the diffuse surfaces: the background map.
    render(gl, geometry, shadeMaterial, {
      ...common,
      u_gather: { type: "1i", value: 6 },
      u_gatherVisibility: { type: "1i", value: 7 },
      u_gatherSize: { type: "2f", value: [gatherTarget.width, gatherTarget.height] },
    }, [...textures, ...gatherTarget.textures.map((handle) => ({ handle }))], {
      framebuffer: backgroundTarget.framebuffer,
      width: backgroundTarget.width,
      height: backgroundTarget.height,
    });

    // 3. Reflection, refraction, Fresnel blend, tone mapping.
    render(gl, geometry, finalMaterial, {
      ...common,
      u_background: { type: "1i", value: 6 },
      u_ior: { type: "1f", value: params.ior },
      u_exposure: { type: "1f", value: EXPOSURE },
      u_showNormals: { type: "1i", value: params.showNormals ? 1 : 0 },
    }, [...textures, { handle: backgroundTarget.texture }]);

    requestAnimationFrame(frame);
  }

  requestAnimationFrame(frame);
}

main().catch((error) => {
  console.error(error);
});
