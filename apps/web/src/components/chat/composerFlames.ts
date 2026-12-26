import { observeResize } from "~/lib/observeResize";

export const FLAME_BLEED = { top: 116, side: 52, bottom: 28 };

const CORNER_RADIUS = 16;
const IGNITION_MS = 900;
const STILL_FRAME_MS = 4200;
const FRAME_GAP_MS = 20;
const MAX_PIXEL_RATIO = 2;

const VERTEX_SHADER = `
attribute vec2 corner;
void main() {
  gl_Position = vec4(corner, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
precision highp float;

uniform vec2 canvasSize;
uniform vec3 bleed;
uniform float pixelRatio;
uniform float cornerRadius;
uniform float seconds;
uniform float ignition;
uniform float darkness;

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
  vec2 cell = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(cell), hash(cell + vec2(1.0, 0.0)), u.x),
    mix(hash(cell + vec2(0.0, 1.0)), hash(cell + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float turbulence(vec2 p) {
  float sum = 0.0;
  float weight = 0.54;
  for (int octave = 0; octave < 4; octave++) {
    sum += weight * noise(p);
    p = mat2(1.6, 1.2, -1.2, 1.6) * p + 17.3;
    weight *= 0.5;
  }
  return sum;
}

float boxDistance(vec2 p, vec2 halfSize) {
  vec2 q = abs(p) - halfSize + cornerRadius;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cornerRadius;
}

vec3 fireColor(float heat) {
  vec3 smolder = mix(vec3(0.96, 0.32, 0.10), vec3(0.78, 0.12, 0.02), darkness);
  vec3 orange = vec3(1.0, 0.42, 0.04);
  vec3 amber = vec3(1.0, 0.68, 0.16);
  vec3 incandescent = mix(vec3(1.0, 0.88, 0.46), vec3(1.0, 0.95, 0.76), darkness);
  vec3 color = mix(smolder, orange, smoothstep(0.0, 0.34, heat));
  color = mix(color, amber, smoothstep(0.30, 0.68, heat));
  return mix(color, incandescent, smoothstep(0.64, 1.0, heat));
}

float plume(vec2 p, float climb, float scale, float speed, float seed) {
  float rise = seconds * speed;
  vec2 flow = vec2(p.x * scale + seed, p.y * scale * 0.42 - rise);
  float drift = noise(flow * vec2(0.55, 0.8) + vec2(seed, -rise * 0.35)) - 0.5;
  float body = turbulence(flow + vec2(drift * (0.8 + 1.8 * climb), 0.0));
  return body * 1.75 - 0.18 - climb * (0.85 + 0.35 * climb);
}

vec2 embers(vec2 p, float layer, float reach) {
  vec2 grid = vec2(17.0 + layer * 7.0, 30.0 + layer * 9.0);
  float column = floor(p.x / grid.x);
  float speed = 34.0 + 34.0 * hash(vec2(column, layer + 3.0));
  float y = p.y - seconds * speed;
  vec2 cell = vec2(column, floor(y / grid.y));
  float seed = hash(cell + layer * 19.7);
  float sway = sin(seconds * (1.6 + seed * 2.6) + seed * 40.0) * 3.0;
  vec2 center = (cell + vec2(0.35 + 0.3 * hash(cell + 7.1), 0.25 + 0.5 * seed)) * grid + vec2(sway, 0.0);
  vec2 offset = (vec2(p.x, y) - center) * vec2(1.0, 0.62);
  float cooling = clamp(p.y / (reach * (0.45 + 0.55 * hash(cell + 4.4))), 0.0, 1.0);
  float radius = (0.8 + 1.25 * hash(cell + 2.9)) * (1.0 - 0.4 * cooling);
  float life = step(0.3, seed) * (1.0 - cooling * cooling) * smoothstep(-2.0, 6.0, p.y);
  float twinkle = 0.65 + 0.35 * sin(seconds * 13.0 + seed * 60.0);
  float distance = dot(offset, offset);
  float point = exp(-distance / (radius * radius));
  vec2 border = min(fract(vec2(p.x, y) / grid), 1.0 - fract(vec2(p.x, y) / grid)) * grid;
  float halo = exp(-distance / (radius * radius * 9.0)) * smoothstep(0.0, 5.0, min(border.x, border.y));
  return vec2(point, halo * 0.42) * life * twinkle;
}

void main() {
  vec2 pixel = gl_FragCoord.xy / pixelRatio;
  vec2 halfSize = (canvasSize - vec2(2.0 * bleed.y, bleed.x + bleed.z)) * 0.5;
  vec2 p = pixel - vec2(bleed.y, bleed.z) - halfSize;
  float edge = boxDistance(p, halfSize);
  if (edge < -14.0) {
    gl_FragColor = vec4(0.0);
    return;
  }

  float up = boxDistance(p + vec2(0.0, 0.5), halfSize) - boxDistance(p - vec2(0.0, 0.5), halfSize);
  float topness = smoothstep(0.1, 0.95, up);
  float lit = smoothstep(0.0, 0.35, ignition * 1.35 - abs(p.x) / halfSize.x);
  float inside = 1.0 - smoothstep(0.5, -0.5, edge);
  float outward = max(edge, 0.0);

  float gust = noise(vec2(p.x * 0.011 + seconds * 0.12, seconds * 0.5));
  float surge = noise(vec2(p.x * 0.034 - seconds * 0.2, seconds * 0.9 + 11.0));
  float reach = mix(17.0 + 9.0 * surge, 38.0 + 40.0 * gust + 24.0 * surge, topness);
  reach = mix(reach, 12.0, smoothstep(0.2, 0.9, -up)) * mix(0.2, 1.0, lit);

  float wisps = plume(p, outward / (reach * 1.35), 0.026, 0.85, 31.0);
  float flames = plume(p, outward / reach, 0.045, 1.35, 7.0);
  float core = exp(-outward / (reach * 0.17)) * (0.72 + 0.4 * noise(vec2(p.x * 0.07, p.y * 0.05 - seconds * 2.6)));

  float haze = smoothstep(0.0, 1.05, wisps) * 0.62;
  float heat = clamp(max(flames, 0.0) * 0.72 + core * 0.62, 0.0, 1.0);
  float body = smoothstep(0.0, 0.5, max(flames, core * 0.8)) * 0.95;

  float flicker = 0.8 + 0.2 * noise(vec2(p.x * 0.02, seconds * 5.0));
  float aura = exp(-outward / mix(9.0, 20.0, topness)) * mix(0.30, 0.42, darkness);
  float bounce = exp(min(edge, 0.0) / 3.8) * 0.40;
  float glow = mix(bounce, aura, inside) * flicker;
  vec3 glowColor = mix(vec3(1.0, 0.45, 0.14), vec3(1.0, 0.34, 0.05), darkness);

  vec4 result = vec4(glowColor, 1.0) * glow;
  haze *= inside;
  body *= inside;
  result = vec4(fireColor(0.12 + 0.3 * wisps), 1.0) * haze + result * (1.0 - haze);
  result = vec4(fireColor(heat), 1.0) * body + result * (1.0 - body);
  result *= lit;

  float height = p.y - halfSize.y;
  if (height > -2.0) {
    vec2 origin = vec2(p.x + 900.0, height);
    vec2 sparks = embers(origin, 0.0, bleed.x) + embers(origin + vec2(7.0, 5.0), 1.0, bleed.x * 1.1);
    sparks = min(sparks, 1.0) * (1.0 - smoothstep(-4.0, 14.0, abs(p.x) - halfSize.x)) * lit;
    vec3 sparkColor = mix(vec3(1.0, 0.46, 0.04), vec3(1.0, 0.80, 0.42), darkness);
    sparkColor = mix(sparkColor, vec3(1.0, 0.95, 0.72), result.a);
    sparks.y *= 1.0 - result.a;
    result = vec4(glowColor, 1.0) * sparks.y + result * (1.0 - sparks.y);
    result = vec4(sparkColor, 1.0) * sparks.x + result * (1.0 - sparks.x);
  }

  vec2 margin = min(pixel, canvasSize - pixel);
  gl_FragColor = result * smoothstep(0.0, 18.0, min(margin.x, margin.y));
}`;

function compileShader(gl: WebGLRenderingContext, type: GLenum, source: string) {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return shader;
}

/** Without WebGL the canvas stays empty and the composer keeps its CSS glow. */
export function startComposerFlames(
  host: HTMLElement,
  { dark, animated }: { dark: boolean; animated: boolean },
) {
  const view = host.ownerDocument.defaultView;
  const canvas = host.ownerDocument.createElement("canvas");
  const gl = canvas.getContext("webgl", {
    antialias: false,
    depth: false,
    powerPreference: "low-power",
  });
  if (!view || !gl) return;
  canvas.className = "absolute inset-0 size-full";
  host.append(canvas);

  const program = gl.createProgram();
  gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
  gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const corner = gl.getAttribLocation(program, "corner");
  gl.enableVertexAttribArray(corner);
  gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);

  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const canvasSize = uniform("canvasSize");
  const pixelRatio = uniform("pixelRatio");
  const seconds = uniform("seconds");
  const ignition = uniform("ignition");
  gl.uniform3f(uniform("bleed"), FLAME_BLEED.top, FLAME_BLEED.side, FLAME_BLEED.bottom);
  gl.uniform1f(uniform("cornerRadius"), CORNER_RADIUS);
  gl.uniform1f(uniform("darkness"), dark ? 1 : 0);

  const startedAt = view.performance.now();
  const draw = (now: number) => {
    const elapsed = animated ? now - startedAt : STILL_FRAME_MS;
    gl.uniform1f(seconds, elapsed / 1000);
    gl.uniform1f(ignition, Math.min(1, elapsed / IGNITION_MS));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const stopObserving = observeResize(host, () => {
    const scale = Math.min(view.devicePixelRatio, MAX_PIXEL_RATIO);
    canvas.width = Math.round(host.clientWidth * scale);
    canvas.height = Math.round(host.clientHeight * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(canvasSize, host.clientWidth, host.clientHeight);
    gl.uniform1f(pixelRatio, scale);
    draw(view.performance.now());
  });

  let frame = 0;
  let pause = 0;
  const tick = (now: number) => {
    draw(now);
    pause = view.setTimeout(() => {
      frame = view.requestAnimationFrame(tick);
    }, FRAME_GAP_MS);
  };
  if (animated) frame = view.requestAnimationFrame(tick);

  return () => {
    view.clearTimeout(pause);
    view.cancelAnimationFrame(frame);
    stopObserving();
    canvas.remove();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
}
