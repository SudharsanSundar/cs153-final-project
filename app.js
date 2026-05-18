const INDEX_FINGER_MCP = 5;
const INDEX_FINGER_TIP = 8;
const TRAIL_LENGTH = 28;
const MIN_SEGMENT_PX = 4;
const TRAIL_GRACE_FRAMES = 24;
/** Extend blade past the fingertip along MCP→tip, as a fraction of that segment length. */
const BLADE_EXTEND_RATIO = 0.45;
/** Min MCP→tip length (px) before using last known finger direction. */
const MIN_BLADE_DIRECTION_PX = 14;
/** Fallback extension (px) when only the tip is reliable. */
const BLADE_FALLBACK_EXTEND_PX = 40;
/** EMA blend toward new samples (higher = snappier, lower = smoother). */
const SMOOTH_ALPHA = 0.42;
/** Faster blend after a brief tracking gap to re-lock on the hand. */
const SMOOTH_ALPHA_RECONNECT = 0.58;

const GRAVITY = 480;
const MAX_FRUITS = 5;
const SPAWN_INTERVAL_MIN = 1.1;
const SPAWN_INTERVAL_MAX = 2.0;
/** Min tip speed (px/s) to register a slice; ignores slow/stationary hand. */
const MIN_SLASH_SPEED = 400;
/** Only the newest N trail segments can slice (the active blade tip). */
const SLICE_TRAIL_SEGMENTS = 8;
/** Approx interval between trail samples (MediaPipe ~30fps). */
const TRAIL_SAMPLE_DT = 1 / 30;
const BLADE_HIT_MARGIN = 10;
const HALF_LIFETIME = 2.2;

const FRUIT_PALETTE = [
  { fill: "#ff5c47", stroke: "#c93420", highlight: "#ff9a8a" },
  { fill: "#ffca3a", stroke: "#c99610", highlight: "#ffe680" },
  { fill: "#7ee05a", stroke: "#4aad28", highlight: "#b8f090" },
  { fill: "#ff85d4", stroke: "#d04aa0", highlight: "#ffc0ea" },
  { fill: "#6eb5ff", stroke: "#2d7fd4", highlight: "#b8dcff" },
];

const video = document.getElementById("cam");
const canvas = document.getElementById("overlay");
const ctx = canvas.getContext("2d");
const statusEl = document.getElementById("status");

/** @type {Map<string, HandBladeState>} */
const bladeTrails = new Map();

/**
 * @typedef {Object} HandBladeState
 * @property {{ x: number, y: number }[]} points
 * @property {number} missedFrames
 * @property {number | null} smoothX
 * @property {number | null} smoothY
 * @property {number | null} lastDirX
 * @property {number | null} lastDirY
 */

function createHandState() {
  return {
    points: [],
    missedFrames: 0,
    smoothX: null,
    smoothY: null,
    lastDirX: null,
    lastDirY: null,
  };
}

/** Raw blade tip: extend along index MCP (#5) → tip (#8). */
function computeRawBladePoint(landmarks, width, height, state) {
  const mcp = landmarks[INDEX_FINGER_MCP];
  const tip = landmarks[INDEX_FINGER_TIP];
  const tipX = tip.x * width;
  const tipY = tip.y * height;
  const mcpX = mcp.x * width;
  const mcpY = mcp.y * height;
  const dx = tipX - mcpX;
  const dy = tipY - mcpY;
  const len = Math.hypot(dx, dy);

  if (len >= MIN_BLADE_DIRECTION_PX) {
    const invLen = 1 / len;
    state.lastDirX = dx * invLen;
    state.lastDirY = dy * invLen;
    const extend = len * BLADE_EXTEND_RATIO;
    return {
      x: tipX + state.lastDirX * extend,
      y: tipY + state.lastDirY * extend,
    };
  }

  if (state.lastDirX != null && state.lastDirY != null) {
    return {
      x: tipX + state.lastDirX * BLADE_FALLBACK_EXTEND_PX,
      y: tipY + state.lastDirY * BLADE_FALLBACK_EXTEND_PX,
    };
  }

  return { x: tipX, y: tipY };
}

function smoothBladePoint(state, raw, reconnect) {
  if (state.smoothX == null || state.smoothY == null) {
    state.smoothX = raw.x;
    state.smoothY = raw.y;
    return { x: raw.x, y: raw.y };
  }

  const alpha = reconnect ? SMOOTH_ALPHA_RECONNECT : SMOOTH_ALPHA;
  state.smoothX += alpha * (raw.x - state.smoothX);
  state.smoothY += alpha * (raw.y - state.smoothY);
  return { x: state.smoothX, y: state.smoothY };
}

/** @type {{ x: number, y: number, vx: number, vy: number, radius: number, color: object }[]} */
const fruits = [];

/** @type {{ x: number, y: number, vx: number, vy: number, radius: number, color: object, startAngle: number, endAngle: number, rotation: number, rotSpeed: number, life: number }[]} */
const halves = [];

let lastFingertips = [];
let spawnTimer = 0;
let lastAnimTime = 0;
let gameRunning = false;
let sliceCount = 0;

function setStatus(message, kind = "") {
  statusEl.textContent = message;
  statusEl.className = "status" + (kind ? ` status--${kind}` : "");
}

function syncCanvasSize() {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

function getHandId(multiHandedness, index) {
  const entry = multiHandedness?.[index];
  if (!entry) return String(index);
  const classification = Array.isArray(entry) ? entry[0] : entry;
  return classification.labelName ?? classification.label ?? String(index);
}

function pushTrailPoint(trail, x, y, force = false) {
  const last = trail[trail.length - 1];
  if (last && !force) {
    const dx = x - last.x;
    const dy = y - last.y;
    if (dx * dx + dy * dy < MIN_SEGMENT_PX * MIN_SEGMENT_PX) return;
  }
  trail.push({ x, y });
  if (trail.length > TRAIL_LENGTH) trail.shift();
}

function segmentHitsCircle(x1, y1, x2, y2, cx, cy, r) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    return Math.hypot(cx - x1, cy - y1) <= r + BLADE_HIT_MARGIN;
  }
  let t = ((cx - x1) * dx + (cy - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const px = x1 + t * dx;
  const py = y1 + t * dy;
  return Math.hypot(cx - px, cy - py) <= r + BLADE_HIT_MARGIN;
}

function segmentSpeed(p0, p1) {
  return Math.hypot(p1.x - p0.x, p1.y - p0.y) / TRAIL_SAMPLE_DT;
}

function spawnFruit() {
  const w = canvas.width;
  const h = canvas.height;
  if (!w || !h) return;

  const radius = 26 + Math.random() * 20;
  fruits.push({
    x: w * (0.12 + Math.random() * 0.76),
    y: h + radius,
    vx: (Math.random() - 0.5) * 180,
    vy: -(720 + Math.random() * 220),
    radius,
    color: FRUIT_PALETTE[Math.floor(Math.random() * FRUIT_PALETTE.length)],
  });
}

function sliceFruit(fruit, cutAngle) {
  const sep = 140;
  const tangent = cutAngle + Math.PI / 2;

  halves.push({
    x: fruit.x,
    y: fruit.y,
    vx: fruit.vx + Math.cos(cutAngle) * sep + Math.cos(tangent) * 90,
    vy: fruit.vy + Math.sin(cutAngle) * sep + Math.sin(tangent) * 90,
    radius: fruit.radius,
    color: fruit.color,
    startAngle: cutAngle,
    endAngle: cutAngle + Math.PI,
    rotation: 0,
    rotSpeed: 5 + Math.random() * 4,
    life: HALF_LIFETIME,
  });

  halves.push({
    x: fruit.x,
    y: fruit.y,
    vx: fruit.vx + Math.cos(cutAngle) * sep - Math.cos(tangent) * 90,
    vy: fruit.vy + Math.sin(cutAngle) * sep - Math.sin(tangent) * 90,
    radius: fruit.radius,
    color: fruit.color,
    startAngle: cutAngle + Math.PI,
    endAngle: cutAngle + Math.PI * 2,
    rotation: 0,
    rotSpeed: -(5 + Math.random() * 4),
    life: HALF_LIFETIME,
  });

  sliceCount++;
}

function checkCollisions(trailList) {
  for (let fi = fruits.length - 1; fi >= 0; fi--) {
    const fruit = fruits[fi];
    let sliced = false;

    for (const trail of trailList) {
      if (trail.length < 2) continue;

      const sliceStart = Math.max(1, trail.length - SLICE_TRAIL_SEGMENTS);
      for (let i = sliceStart; i < trail.length; i++) {
        const p0 = trail[i - 1];
        const p1 = trail[i];
        if (segmentSpeed(p0, p1) < MIN_SLASH_SPEED) continue;

        if (segmentHitsCircle(p0.x, p0.y, p1.x, p1.y, fruit.x, fruit.y, fruit.radius)) {
          const cutAngle = Math.atan2(p1.y - p0.y, p1.x - p0.x);
          sliceFruit(fruit, cutAngle);
          fruits.splice(fi, 1);
          sliced = true;
          break;
        }
      }
      if (sliced) break;
    }
  }
}

function updateFruits(dt) {
  const h = canvas.height;
  const w = canvas.width;

  for (let i = fruits.length - 1; i >= 0; i--) {
    const f = fruits[i];
    f.vy += GRAVITY * dt;
    f.x += f.vx * dt;
    f.y += f.vy * dt;

    if (f.y - f.radius > h + 80 || f.x < -f.radius - 80 || f.x > w + f.radius + 80) {
      fruits.splice(i, 1);
    }
  }
}

function updateHalves(dt) {
  for (let i = halves.length - 1; i >= 0; i--) {
    const half = halves[i];
    half.vy += GRAVITY * dt;
    half.x += half.vx * dt;
    half.y += half.vy * dt;
    half.rotation += half.rotSpeed * dt;
    half.life -= dt;

    if (half.life <= 0) halves.splice(i, 1);
  }
}

function drawFruit(fruit) {
  const { x, y, radius, color } = fruit;
  const grad = ctx.createRadialGradient(
    x - radius * 0.35,
    y - radius * 0.35,
    radius * 0.1,
    x,
    y,
    radius
  );
  grad.addColorStop(0, color.highlight);
  grad.addColorStop(0.55, color.fill);
  grad.addColorStop(1, color.fill);

  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.strokeStyle = color.stroke;
  ctx.lineWidth = 3;
  ctx.stroke();
}

function drawFruitHalf(half) {
  const alpha = Math.min(1, half.life / 0.4);
  const { x, y, radius, color, startAngle, endAngle, rotation } = half;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(x, y);
  ctx.rotate(rotation);

  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.arc(0, 0, radius, startAngle, endAngle);
  ctx.closePath();
  ctx.fillStyle = color.fill;
  ctx.fill();
  ctx.strokeStyle = color.stroke;
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(
    Math.cos((startAngle + endAngle) / 2) * radius,
    Math.sin((startAngle + endAngle) / 2) * radius
  );
  ctx.strokeStyle = "rgba(255, 255, 255, 0.55)";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.restore();
}

function drawBladeTrail(trail) {
  if (trail.length < 2) return;

  const n = trail.length - 1;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.globalCompositeOperation = "lighter";

  for (let i = 1; i < trail.length; i++) {
    const t = i / n;
    const prev = trail[i - 1];
    const curr = trail[i];

    ctx.beginPath();
    ctx.moveTo(prev.x, prev.y);
    ctx.lineTo(curr.x, curr.y);
    ctx.strokeStyle = `rgba(100, 255, 210, ${0.12 + t * 0.75})`;
    ctx.lineWidth = 3 + t * 14;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(prev.x, prev.y);
    ctx.lineTo(curr.x, curr.y);
    ctx.strokeStyle = `rgba(220, 255, 245, ${t * 0.45})`;
    ctx.lineWidth = 1 + t * 4;
    ctx.stroke();
  }

  ctx.restore();
}

function drawFingertipDot(x, y) {
  const radius = 14;
  const glow = ctx.createRadialGradient(x, y, 0, x, y, radius * 2.5);
  glow.addColorStop(0, "rgba(120, 255, 200, 0.9)");
  glow.addColorStop(0.4, "rgba(80, 220, 180, 0.35)");
  glow.addColorStop(1, "rgba(80, 220, 180, 0)");

  ctx.beginPath();
  ctx.fillStyle = glow;
  ctx.arc(x, y, radius * 2.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.beginPath();
  ctx.fillStyle = "#7dffc8";
  ctx.arc(x, y, radius * 0.45, 0, Math.PI * 2);
  ctx.fill();

  ctx.beginPath();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
  ctx.lineWidth = 2;
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.stroke();
}

function renderFrame(trailList, fingertips) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  for (const fruit of fruits) {
    drawFruit(fruit);
  }
  for (const half of halves) {
    drawFruitHalf(half);
  }
  for (const trail of trailList) {
    drawBladeTrail(trail);
  }
  for (const { x, y } of fingertips) {
    drawFingertipDot(x, y);
  }
}

function gameLoop(timestamp) {
  requestAnimationFrame(gameLoop);

  if (!gameRunning || !canvas.width) return;

  if (!lastAnimTime) lastAnimTime = timestamp;
  const dt = Math.min((timestamp - lastAnimTime) / 1000, 0.05);
  lastAnimTime = timestamp;

  spawnTimer -= dt;
  if (spawnTimer <= 0 && fruits.length < MAX_FRUITS) {
    spawnFruit();
    spawnTimer =
      SPAWN_INTERVAL_MIN +
      Math.random() * (SPAWN_INTERVAL_MAX - SPAWN_INTERVAL_MIN);
  }

  updateFruits(dt);
  updateHalves(dt);

  const trailList = [...bladeTrails.values()].map((s) => s.points);
  checkCollisions(trailList);
  renderFrame(trailList, lastFingertips);

  if (sliceCount > 0) {
    setStatus(`Sliced: ${sliceCount} — slash the fruit!`, "ok");
  } else if (lastFingertips.length > 0) {
    setStatus("Slash fast to slice the fruit", "ok");
  }
}

const hands = new Hands({
  locateFile: (file) =>
    `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
});

hands.setOptions({
  maxNumHands: 2,
  modelComplexity: 1,
  minDetectionConfidence: 0.7,
  minTrackingConfidence: 0.5,
});

hands.onResults((results) => {
  syncCanvasSize();

  const seenThisFrame = new Set();
  lastFingertips = [];

  if (results.multiHandLandmarks) {
    for (let i = 0; i < results.multiHandLandmarks.length; i++) {
      const landmarks = results.multiHandLandmarks[i];
      const handId = getHandId(results.multiHandedness, i);

      seenThisFrame.add(handId);

      let state = bladeTrails.get(handId);
      if (!state) {
        state = createHandState();
        bladeTrails.set(handId, state);
      }

      const reconnect = state.missedFrames > 0;
      state.missedFrames = 0;

      const raw = computeRawBladePoint(
        landmarks,
        canvas.width,
        canvas.height,
        state
      );
      const { x, y } = smoothBladePoint(state, raw, reconnect);
      pushTrailPoint(state.points, x, y, reconnect);
      lastFingertips.push({ x, y });
    }
  }

  for (const [handId, state] of [...bladeTrails.entries()]) {
    if (!seenThisFrame.has(handId)) {
      state.missedFrames++;
      if (state.missedFrames > TRAIL_GRACE_FRAMES) {
        bladeTrails.delete(handId);
      }
    }
  }
});

async function start() {
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus("Camera API not supported in this browser.", "error");
    return;
  }

  video.addEventListener("loadedmetadata", syncCanvasSize);
  window.addEventListener("resize", syncCanvasSize);

  const camera = new Camera(video, {
    onFrame: async () => {
      await hands.send({ image: video });
    },
    width: 1280,
    height: 720,
  });

  try {
    await camera.start();
    syncCanvasSize();
    gameRunning = true;
    lastAnimTime = performance.now();
    spawnTimer = 0.8;
    requestAnimationFrame(gameLoop);
    setStatus("Camera ready — slash the fruit!", "ok");
  } catch (err) {
    console.error(err);
    setStatus(
      err.name === "NotAllowedError"
        ? "Camera permission denied. Allow access and reload."
        : "Could not start camera. Check permissions and reload.",
      "error"
    );
  }
}

start();
