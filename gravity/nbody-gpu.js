/**
 * Self-gravitating N-body on the graphics card (WebGL 2), hub #535.
 *
 * Direct summation: every star feels every other star, so the forces are exact up to float32
 * rounding (no tree, no opening angle). Same units, softening and kick–drift–kick leapfrog as
 * nbody.js, and the same optional rigid halos (`fixed`).
 *
 * State lives in RGBA32F textures, one texel per particle, laid out in rows of `width` texels:
 *   position  xyz, mass in w
 *   velocity  xyz, group in w
 *   force     acceleration xyz, potential from the particles in w (no self term, no rigid halos)
 * Each step is three passes: kick and drift together (two outputs), forces, kick. Positions and
 * velocities never come back to the processor except for diagnostics (`read`, `readAsync`).
 *
 * Needs EXT_color_buffer_float to draw into float textures. `supported(gl)` says whether it is there.
 */

const VERT = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

// Forces from every particle. Each row of the texture is summed on its own before it is added to
// the total, which keeps float32 rounding to about √N instead of N times the unit roundoff.
export const FORCE_FS = `${HEAD}
uniform sampler2D uPos;
uniform int uWidth, uCount;
uniform float uEps2;
uniform int uFixed;
uniform vec4 uFixedA[2];   // centre xyz, kind (0 Hernquist, 1 Plummer)
uniform vec2 uFixedB[2];   // mass, scale
out vec4 outForce;
void main() {
  ivec2 me = ivec2(gl_FragCoord.xy);
  vec4 p = texelFetch(uPos, me, 0);
  vec3 acc = vec3(0.0);
  float phi = 0.0;
  int rows = (uCount + uWidth - 1) / uWidth;
  for (int y = 0; y < rows; y++) {
    vec3 ra = vec3(0.0);
    float rp = 0.0;
    int cols = min(uWidth, uCount - y * uWidth);
    for (int x = 0; x < cols; x++) {
      vec4 q = texelFetch(uPos, ivec2(x, y), 0);
      vec3 d = q.xyz - p.xyz;
      float inv = inversesqrt(dot(d, d) + uEps2);
      float mi = q.w * inv;
      ra += (mi * inv * inv) * d;
      rp -= mi;
    }
    acc += ra;
    phi += rp;
  }
  // The particle's own term: no force, but -m/eps in the sum above.
  phi += p.w * inversesqrt(uEps2);
  for (int k = 0; k < 2; k++) {
    if (k >= uFixed) break;
    vec3 d = p.xyz - uFixedA[k].xyz;
    float r = length(d) + 1e-12;
    float m = uFixedB[k].x, a = uFixedB[k].y;
    if (uFixedA[k].w < 0.5) { float ra = r + a; acc -= (m / (ra * ra * r)) * d; }
    else { float inv = inversesqrt(r * r + a * a); acc -= (m * inv * inv * inv) * d; }
  }
  outForce = vec4(acc, phi);
}`;

// Half kick, then drift. Two outputs: position and velocity.
const KICK_DRIFT_FS = `${HEAD}
uniform sampler2D uPos, uVel, uForce;
uniform float uHalf, uDt;
layout(location = 0) out vec4 outPos;
layout(location = 1) out vec4 outVel;
void main() {
  ivec2 me = ivec2(gl_FragCoord.xy);
  vec4 p = texelFetch(uPos, me, 0), v = texelFetch(uVel, me, 0);
  v.xyz += uHalf * texelFetch(uForce, me, 0).xyz;
  p.xyz += uDt * v.xyz;
  outPos = p;
  outVel = v;
}`;

const KICK_FS = `${HEAD}
uniform sampler2D uVel, uForce;
uniform float uHalf;
out vec4 outVel;
void main() {
  ivec2 me = ivec2(gl_FragCoord.xy);
  vec4 v = texelFetch(uVel, me, 0);
  v.xyz += uHalf * texelFetch(uForce, me, 0).xyz;
  outVel = v;
}`;

export function supported(gl) {
  return !!(gl && typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext && gl.getExtension('EXT_color_buffer_float'));
}

function compile(gl, vs, fs) {
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('N-body shader: ' + gl.getShaderInfoLog(sh));
    gl.attachShader(prog, sh);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('N-body program: ' + gl.getProgramInfoLog(prog));
  const u = {};
  const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i++) {
    const name = gl.getActiveUniform(prog, i).name.replace(/\[0\]$/, '');
    u[name] = gl.getUniformLocation(prog, name);
  }
  return { prog, u };
}

/** Texture width for n particles: rows of up to 64 texels keep the inner loop short and even. */
export function layout(n) {
  const width = Math.max(1, Math.min(64, n));
  return { width, height: Math.max(1, Math.ceil(n / width)) };
}

/**
 * ic: {pos, vel (Float64Array 3n), mass, group, fixed}. The arrays are copied to the card as float32.
 */
export function createGpuNBody(gl, ic, { softening = 0.05 } = {}) {
  if (!supported(gl)) throw new Error('This graphics card cannot draw into float textures.');
  const n = ic.mass.length;
  const { width, height } = layout(n);
  const fixed = (ic.fixed || []).slice(0, 2);
  const eps2 = softening * softening;

  const force = compile(gl, VERT, FORCE_FS), kickDrift = compile(gl, VERT, KICK_DRIFT_FS), kick = compile(gl, VERT, KICK_FS);
  const vao = gl.createVertexArray();

  function texture(data) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, data);
    return t;
  }
  const packed = (src, w) => {
    const out = new Float32Array(4 * width * height);
    for (let i = 0; i < n; i++) { out[4 * i] = src[3 * i]; out[4 * i + 1] = src[3 * i + 1]; out[4 * i + 2] = src[3 * i + 2]; out[4 * i + 3] = w(i); }
    return out;
  };
  // Padding texels have zero mass, so they pull on nothing.
  const pos = [texture(packed(ic.pos, (i) => ic.mass[i])), texture(null)];
  const vel = [texture(packed(ic.vel, (i) => ic.group[i])), texture(null)];
  const acc = texture(null);
  const fbo = gl.createFramebuffer();
  let cur = 0, forcesValid = false, time = 0, steps = 0;
  let pbo = null, fence = null, readMeta = null;

  function target(...textures) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    textures.forEach((t, k) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + k, gl.TEXTURE_2D, t, 0));
    for (let k = textures.length; k < 2; k++) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + k, gl.TEXTURE_2D, null, 0);
    gl.drawBuffers(textures.map((_, k) => gl.COLOR_ATTACHMENT0 + k));
  }
  function bind(prog, unit, name, tex) {
    gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(prog.u[name], unit);
  }
  function pass(prog) {
    gl.viewport(0, 0, width, height);
    gl.bindVertexArray(vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  // Leaves no state behind that a drawing pass could trip over.
  function save() {
    return { fb: gl.getParameter(gl.FRAMEBUFFER_BINDING), vp: gl.getParameter(gl.VIEWPORT), blend: gl.isEnabled(gl.BLEND), scissor: gl.isEnabled(gl.SCISSOR_TEST) };
  }
  function restore(s) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
    gl.viewport(s.vp[0], s.vp[1], s.vp[2], s.vp[3]);
    if (s.blend) gl.enable(gl.BLEND);
    if (s.scissor) gl.enable(gl.SCISSOR_TEST);
    gl.bindVertexArray(null);
  }

  function computeForces() {
    target(acc);
    gl.useProgram(force.prog);
    bind(force, 0, 'uPos', pos[cur]);
    gl.uniform1i(force.u.uWidth, width); gl.uniform1i(force.u.uCount, n); gl.uniform1f(force.u.uEps2, eps2);
    gl.uniform1i(force.u.uFixed, fixed.length);
    const a = new Float32Array(8), b = new Float32Array(4);
    fixed.forEach((f, k) => {
      const c = f.centre || [0, 0, 0];
      a.set([c[0], c[1], c[2], f.type === 'plummer' ? 1 : 0], 4 * k); b.set([f.mass, f.scale], 2 * k);
    });
    gl.uniform4fv(force.u.uFixedA, a); gl.uniform2fv(force.u.uFixedB, b);
    pass(force);
    forcesValid = true;
  }

  const sim = {
    n, width, height, softening, fixed,
    get time() { return time; },
    get steps() { return steps; },
    /** A copy started by readStart() is still on its way. */
    get reading() { return !!fence; },
    /** The current position texture (xyz, mass) and velocity texture (xyz, group). */
    get positions() { return pos[cur]; },
    get velocities() { return vel[cur]; },
    /** `count` leapfrog steps of `dt`. */
    step(dt, count = 1) {
      if (count <= 0) return;
      const s = save();
      gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST);
      if (!forcesValid) computeForces();
      for (let k = 0; k < count; k++) {
        const nxt = 1 - cur;
        target(pos[nxt], vel[nxt]);
        gl.useProgram(kickDrift.prog);
        bind(kickDrift, 0, 'uPos', pos[cur]); bind(kickDrift, 1, 'uVel', vel[cur]); bind(kickDrift, 2, 'uForce', acc);
        gl.uniform1f(kickDrift.u.uHalf, 0.5 * dt); gl.uniform1f(kickDrift.u.uDt, dt);
        pass(kickDrift);
        cur = nxt;
        computeForces();
        target(vel[1 - cur]);
        gl.useProgram(kick.prog);
        bind(kick, 0, 'uVel', vel[cur]); bind(kick, 1, 'uForce', acc);
        gl.uniform1f(kick.u.uHalf, 0.5 * dt);
        pass(kick);
        // The kicked velocities are in the other texture: swap the velocity pair alone.
        [vel[0], vel[1]] = [vel[1], vel[0]];
        time += dt; steps++;
      }
      restore(s);
    },
    /** Waits for the card. For tests and the precision check only, never inside a frame. */
    read() {
      const s = save();
      if (!forcesValid) computeForces();
      const out = {};
      for (const [key, tex] of [['pos', pos[cur]], ['vel', vel[cur]], ['force', acc]]) {
        target(tex);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        const buf = new Float32Array(4 * width * height);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, buf);
        out[key] = buf;
      }
      restore(s);
      return out;
    },
    /**
     * Starts copying positions, velocities and forces into a buffer without waiting for the card.
     * `readPoll()` in a later frame returns them once the card is done ({pos, vel, force, time, steps}),
     * or null. One copy at a time; returns false while one is under way.
     */
    readStart() {
      if (fence) return false;
      const s = save();
      gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST);
      if (!forcesValid) computeForces();
      const bytes = 16 * width * height;
      // STREAM_COPY, not STREAM_READ: Chrome keeps a spare copy of READ buffers for a faster read that
      // WebGL's getBufferSubData does not use (the read took the same 0.2 ms either way), then warns
      // when the next copy throws it away.
      if (!pbo) { pbo = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo); gl.bufferData(gl.PIXEL_PACK_BUFFER, 3 * bytes, gl.STREAM_COPY); }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      [pos[cur], vel[cur], acc].forEach((tex, k) => {
        target(tex);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, k * bytes);
      });
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      readMeta = { time, steps };
      restore(s);
      return true;
    },
    readPoll() {
      if (!fence) return null;
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status !== gl.ALREADY_SIGNALED && status !== gl.CONDITION_SATISFIED) {
        if (status === gl.WAIT_FAILED) { gl.deleteSync(fence); fence = null; }
        return null;
      }
      const m = 4 * width * height, all = new Float32Array(3 * m);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, all);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.deleteSync(fence); fence = null;
      return { pos: all.subarray(0, m), vel: all.subarray(m, 2 * m), force: all.subarray(2 * m), ...readMeta };
    },
    dispose() {
      if (fence) gl.deleteSync(fence);
      if (pbo) gl.deleteBuffer(pbo);
      for (const t of [...pos, ...vel, acc]) gl.deleteTexture(t);
      gl.deleteFramebuffer(fbo); gl.deleteVertexArray(vao);
      for (const p of [force, kickDrift, kick]) gl.deleteProgram(p.prog);
    },
  };
  return sim;
}

/**
 * Diagnostics from a read: kinetic and potential energy (float64 sums, rigid halos added on the
 * processor), angular momentum about the origin and linear momentum.
 */
export function diagnostics(read, n, fixed = []) {
  const { pos, vel, force } = read;
  let kinetic = 0, potential = 0;
  const L = [0, 0, 0], P = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const o = 4 * i, m = pos[o + 3];
    const x = pos[o], y = pos[o + 1], z = pos[o + 2], vx = vel[o], vy = vel[o + 1], vz = vel[o + 2];
    kinetic += 0.5 * m * (vx * vx + vy * vy + vz * vz);
    potential += 0.5 * m * force[o + 3];
    for (const f of fixed) {
      const c = f.centre || [0, 0, 0];
      const r = Math.hypot(x - c[0], y - c[1], z - c[2]) + 1e-12;
      potential += m * (f.type === 'plummer' ? -f.mass / Math.sqrt(r * r + f.scale * f.scale) : -f.mass / (r + f.scale));
    }
    L[0] += m * (y * vz - z * vy); L[1] += m * (z * vx - x * vz); L[2] += m * (x * vy - y * vx);
    P[0] += m * vx; P[1] += m * vy; P[2] += m * vz;
  }
  return { kinetic, potential, total: kinetic + potential, L, P };
}
