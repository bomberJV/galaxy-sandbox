/**
 * Drawing for the self-gravitating modes on the graphics card (hub #535), the same picture as the
 * 2D drawing in nbody-view.js:
 *   the background color, then per panel the faint background dots (over), the particles as
 *   additive squares (the 2D drawing's 'lighter'), then the panel labels, the "building" text and
 *   the divider, drawn once with the 2D canvas into a texture and laid over the top.
 * The squares cover pixels the way the 2D canvas covers them: each pixel gets the share of its
 * area that the square covers, so a 1.6-pixel star looks the same in both.
 *
 * Particles come either from an array the worker sent (positions xyz, float32) or straight from
 * the position texture of the card's own simulation (nbody-gpu.js), which never leaves the card.
 */

const RECT_FS = `#version 300 es
precision highp float;
in vec4 vColor;
flat in vec4 vRect;    // left, top, right, bottom in device pixels, y down
uniform float uHeight; // drawing buffer height
out vec4 outColor;
void main() {
  vec2 px = vec2(gl_FragCoord.x, uHeight - gl_FragCoord.y);
  vec2 lo = max(px - 0.5, vRect.xy), hi = min(px + 0.5, vRect.zw);
  float cover = max(hi.x - lo.x, 0.0) * max(hi.y - lo.y, 0.0);
  if (cover <= 0.0) discard;
  outColor = vColor * cover;   // premultiplied
}`;

// Shared by both particle sources and by the background dots.
function rectVS(source) {
  return `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
${source === 'texture' ? `uniform sampler2D uPos, uVel; uniform int uWidth;` : source === 'buffer' ? `in vec3 aPos; in float aGroup;` : `in vec2 aDot; in float aAlpha;`}
uniform vec2 uCss;         // CSS size of the canvas
uniform vec2 uDevice;      // device pixels per CSS pixel, x and y
uniform vec4 uBox;         // panel x, y, w, h (CSS)
uniform vec3 uCentre;
uniform vec4 uTurn;        // cos yaw, sin yaw, cos tilt, sin tilt
uniform float uScale, uSize;
uniform vec4 uColors[6];   // rgb, alpha
uniform int uShowHalo;
out vec4 vColor;
flat out vec4 vRect;
void main() {
  vec2 css; float size; vec4 color;
${source === 'dots' ? `
  css = uBox.xy + aDot * uBox.zw;
  size = 1.0;
  color = vec4(169.0, 189.0, 176.0, 255.0 * aAlpha) / 255.0;
  vec2 corner = css;` : `
  ${source === 'texture'
    ? `ivec2 at = ivec2(gl_VertexID % uWidth, gl_VertexID / uWidth);
  vec3 p = texelFetch(uPos, at, 0).xyz; int g = int(texelFetch(uVel, at, 0).w + 0.5);`
    : `vec3 p = aPos; int g = int(aGroup + 0.5);`}
  p -= uCentre;
  float xx = p.x * uTurn.x - p.z * uTurn.y, zz = p.x * uTurn.y + p.z * uTurn.x;
  float yy = p.y * uTurn.z - zz * uTurn.w;
  css = vec2(uBox.x + uBox.z / 2.0 + xx * uScale, uBox.y + uBox.w / 2.0 + yy * uScale);
  size = uSize;
  color = uColors[g < 6 ? g : 0];
  bool hidden = (g == 2 || g == 5) && uShowHalo == 0;
  bool outside = css.x < uBox.x - 2.0 || css.x > uBox.x + uBox.z + 2.0 || css.y < uBox.y - 2.0 || css.y > uBox.y + uBox.w + 2.0;
  if (hidden || outside) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; vColor = vec4(0.0); vRect = vec4(0.0); return; }
  vec2 corner = css - size / 2.0;`}
  vec2 lo = corner * uDevice, hi = (corner + size) * uDevice;
  vec2 mid = (lo + hi) / 2.0, dev = uCss * uDevice;
  gl_Position = vec4(mid.x / dev.x * 2.0 - 1.0, 1.0 - mid.y / dev.y * 2.0, 0.0, 1.0);
  gl_PointSize = ceil(max(hi.x - lo.x, hi.y - lo.y)) + 2.0;
  vColor = vec4(color.rgb * color.a, color.a);
  vRect = vec4(lo, hi);
}`;
}

const QUAD_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
const QUAD_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
in vec2 vUv;
out vec4 outColor;
void main() { outColor = texture(uTex, vUv); }`;

function program(gl, vs, fs, attribs = []) {
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('Galaxy drawing shader: ' + gl.getShaderInfoLog(sh));
    gl.attachShader(prog, sh);
  }
  attribs.forEach((name, i) => gl.bindAttribLocation(prog, i, name));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('Galaxy drawing program: ' + gl.getProgramInfoLog(prog));
  const u = {};
  const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i++) {
    const name = gl.getActiveUniform(prog, i).name.replace(/\[0\]$/, '');
    u[name] = gl.getUniformLocation(prog, name);
  }
  return { prog, u };
}

function rgba(hex, alpha) {
  const v = parseInt(hex.slice(1), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255, alpha];
}

/** Throws if the card cannot draw the stars (the caller then draws in 2D on a fresh canvas). */
export function createCardDrawing(gl, { colors, background }) {
  const sizes = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE);
  if (!sizes || sizes[1] < 16) throw new Error('This graphics card draws points too small.');
  const byTexture = program(gl, rectVS('texture'), RECT_FS);
  const byBuffer = program(gl, rectVS('buffer'), RECT_FS, ['aPos', 'aGroup']);
  const dots = program(gl, rectVS('dots'), RECT_FS, ['aDot', 'aAlpha']);
  const quad = program(gl, QUAD_VS, QUAD_FS);
  const bg = rgba(background, 1);

  // The background dots: one buffer, the same for every panel.
  const dotVao = gl.createVertexArray(), dotBuf = gl.createBuffer();
  let dotCount = 0;
  function setDots(list) {
    const data = new Float32Array(3 * list.length);
    list.forEach(([x, y, a], i) => { data[3 * i] = x; data[3 * i + 1] = y; data[3 * i + 2] = 0.08 + a * 0.2; });
    gl.bindVertexArray(dotVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, dotBuf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 12, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 12, 8);
    gl.bindVertexArray(null);
    dotCount = list.length;
  }

  // Particles the worker sent: one buffer pair per panel.
  const buffers = new Map();
  function bufferFor(panel) {
    let b = buffers.get(panel);
    if (!b) {
      b = { vao: gl.createVertexArray(), pos: gl.createBuffer(), group: gl.createBuffer(), n: 0, groupOf: null, posOf: null };
      buffers.set(panel, b);
    }
    gl.bindVertexArray(b.vao);
    if (b.groupOf !== panel.group) {
      gl.bindBuffer(gl.ARRAY_BUFFER, b.group);
      gl.bufferData(gl.ARRAY_BUFFER, Float32Array.from(panel.group), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 0, 0);
      b.groupOf = panel.group;
    }
    if (b.posOf !== panel.pos) {
      gl.bindBuffer(gl.ARRAY_BUFFER, b.pos);
      gl.bufferData(gl.ARRAY_BUFFER, panel.pos, gl.STREAM_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      b.posOf = panel.pos;
    }
    b.n = panel.n;
    return b;
  }
  function forget(panel) {
    const b = buffers.get(panel);
    if (!b) return;
    gl.deleteVertexArray(b.vao); gl.deleteBuffer(b.pos); gl.deleteBuffer(b.group);
    buffers.delete(panel);
  }

  // Labels, the "building" text and the divider: 2D canvas, redrawn only when they change.
  const overlay = document.createElement('canvas');
  // Kept in memory rather than on the card, so its pixels can be read without a stall.
  const octx = overlay.getContext('2d', { willReadFrequently: true });
  const overlayTex = gl.createTexture();
  const emptyVao = gl.createVertexArray();
  let overlayKey = '';
  function updateOverlay(key, w, h, paint) {
    if (key === overlayKey) return;
    overlayKey = key;
    const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight;
    if (overlay.width !== W) overlay.width = W;
    if (overlay.height !== H) overlay.height = H;
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, W, H);
    octx.setTransform(W / w, 0, 0, H / h, 0, 0);
    paint(octx);
    gl.bindTexture(gl.TEXTURE_2D, overlayTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    // From the pixels in memory: handing the card the canvas itself stalled on a read back.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, octx.getImageData(0, 0, W, H));
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  function common(p, s) {
    gl.useProgram(p.prog);
    gl.uniform2f(p.u.uCss, s.width, s.height);
    gl.uniform2f(p.u.uDevice, gl.drawingBufferWidth / s.width, gl.drawingBufferHeight / s.height);
    gl.uniform1f(p.u.uHeight, gl.drawingBufferHeight);
  }

  /**
   * s: {width, height (CSS), boxes, panels: [{n, group, pos | sim, centre, label}], camera: {yaw, tilt, zoom},
   *     viewRadius, showHalo, overlayKey, paintOverlay(ctx)}
   */
  function draw(s) {
    const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.enable(gl.SCISSOR_TEST);
    const sx = W / s.width, sy = H / s.height;
    const turn = [Math.cos(s.camera.yaw), Math.sin(s.camera.yaw), Math.cos(s.camera.tilt), Math.sin(s.camera.tilt)];
    s.panels.forEach((p, i) => {
      const box = s.boxes[i] || s.boxes[0];
      // The 2D drawing clips each panel to its box.
      const x0 = Math.max(0, Math.floor(box.x * sx)), x1 = Math.min(W, Math.ceil((box.x + box.w) * sx));
      const y0 = Math.max(0, Math.floor(box.y * sy)), y1 = Math.min(H, Math.ceil((box.y + box.h) * sy));
      gl.scissor(x0, H - y1, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      if (dotCount) {
        common(dots, s);
        gl.uniform4f(dots.u.uBox, box.x, box.y, box.w, box.h);
        gl.bindVertexArray(dotVao);
        gl.drawArrays(gl.POINTS, 0, dotCount);
      }
      if (!p.n || !(p.pos || p.sim)) return;
      const prog = p.sim ? byTexture : byBuffer;
      common(prog, s);
      gl.uniform4f(prog.u.uBox, box.x, box.y, box.w, box.h);
      gl.uniform3f(prog.u.uCentre, p.centre[0], p.centre[1], p.centre[2]);
      gl.uniform4f(prog.u.uTurn, turn[0], turn[1], turn[2], turn[3]);
      gl.uniform1f(prog.u.uScale, Math.min(box.w, box.h) / (2.1 * s.viewRadius) * s.camera.zoom);
      gl.uniform1f(prog.u.uSize, Math.max(1, Math.min(2.2, Math.min(box.w, box.h) / 300)) * (p.n > 4000 ? 0.9 : 1.15));
      const cols = new Float32Array(24);
      colors.forEach(([hex, alpha], g) => cols.set(rgba(hex, alpha * (p.n > 4000 ? 0.75 : 1)), 4 * g));
      gl.uniform4fv(prog.u.uColors, cols);
      gl.uniform1i(prog.u.uShowHalo, s.showHalo ? 1 : 0);
      gl.blendFunc(gl.ONE, gl.ONE);   // 'lighter'
      if (p.sim) {
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, p.sim.positions); gl.uniform1i(prog.u.uPos, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, p.sim.velocities); gl.uniform1i(prog.u.uVel, 1);
        gl.uniform1i(prog.u.uWidth, p.sim.width);
        gl.bindVertexArray(emptyVao);
      } else {
        gl.bindVertexArray(bufferFor(p).vao);
      }
      gl.drawArrays(gl.POINTS, 0, p.n);
    });
    gl.disable(gl.SCISSOR_TEST);
    updateOverlay(s.overlayKey, s.width, s.height, s.paintOverlay);
    gl.useProgram(quad.prog);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, overlayTex); gl.uniform1i(quad.u.uTex, 0);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
  }

  return { draw, setDots, forget, invalidate() { overlayKey = ''; } };
}
