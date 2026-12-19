<script setup>
const props = defineProps({ roomId: String, token: String });
const config = useRuntimeConfig();
const canvas = ref(null);
const connected = ref(false);
const startPending = ref(false);
const notice = ref("");
const roundMask = ref(null);
const roundRevealRing = ref(null);
const room = ref(null);
const playerId = ref("");
const scoreboardOpen = ref(false);
const state = reactive({ maze: null, players: [], bullets: [], pickups: [], traps: [], explosions: [], lasers: [], laserAims: [] });
const keys = reactive({ w: false, s: false });
let socket;
let frame;
let startTimer;
let fire = false;
let placeTrap = false;
let mouse = { x: 0, y: 0 };
let hasMouse = false;
let renderPlayers = [];
let renderBullets = [];
let lastSnapshotAt = 0;
let roundRevealSpawn = null;
let roundRevealStartedAt = 0;
// 遮罩动画每部分时长
let roundRevealPhaseDurationMs = 600;
let pickupPreview = null;
let pickupBursts = [];
const pickupImages = new Map();
const missileImages = new Map();
const MISSILE_TURN_MS = 70;
const PICKUP_BURST_LIFE = 480;
const wifiEmitters = new Map();
const WIFI_PULSE_INTERVAL = 260;
const WIFI_PULSE_LIFE = 860;
const weaponNames = { laser: "激光", fragmentBomb: "碎片炸弹", wifi: "WIFI 弹", gatling: "加特林", tracking: "追踪导弹" };

const isOwner = computed(() => room.value?.ownerId === playerId.value);
const isLargeMap = computed(() => room.value?.mapType === "large");
const myPlayer = computed(() => room.value?.players?.find((player) => player.id === playerId.value) || renderPlayers.find((player) => player.id === playerId.value));
const scoreboardVisible = computed(() => !isLargeMap.value || scoreboardOpen.value || room.value?.status === "waiting");
watch(
  isLargeMap,
  (enabled) => {
    if (import.meta.client) document.body.classList.toggle("large-map-active", enabled);
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  if (import.meta.client) document.body.classList.remove("large-map-active");
});
function send() {
  if (roundRevealStartedAt && performance.now() - roundRevealStartedAt < roundRevealPhaseDurationMs * 3) {
    fire = false;
    placeTrap = false;
    return;
  }
  if (roundRevealStartedAt) {
    roundRevealStartedAt = 0;
    if (socket?.readyState === 1) socket.send(JSON.stringify({ type: "round_ready" }));
  }
  const angle = currentAngle();
  if (socket?.readyState === 1) {
    socket.send(JSON.stringify({ type: "input", keys, angle, aimAngle: angle, ...(hasMouse ? { aimX: mouse.x, aimY: mouse.y } : {}), fire, placeTrap }));
  }
  placeTrap = false;
}
function currentAngle() {
  const me = renderPlayers.find((player) => player.id === playerId.value);
  return me ? Math.atan2(mouse.y - me.y, mouse.x - me.x) : 0;
}
function connect() {
  const httpUrl = new URL(config.public.apiBase);
  // const url = new URL((httpUrl.protocol === "https:" ? "wss:" : "ws:") + "//" + httpUrl.host + "/ws");
  const wsProto = httpUrl.protocol === "https:" ? "wss:" : "ws:";
  const wsPath = httpUrl.pathname.replace(/\/$/, "") + "/ws";
  const url = new URL(`${wsProto}//${httpUrl.host}${wsPath}`);

  url.searchParams.set("room", props.roomId);
  url.searchParams.set("token", props.token);
  socket = new WebSocket(url);
  socket.onopen = () => {
    connected.value = true;
  };
  socket.onclose = () => {
    connected.value = false;
    if (startPending.value) notice.value = "连接已断开，请重新进入房间";
    finishStart();
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "hello") {
      room.value = message.room;
      playerId.value = message.playerId;
      state.maze = message.maze;
    }
    if (message.room) room.value = message.room;
    if (message.room && message.room.status !== "waiting") finishStart();
    if (message.type === "notice") {
      notice.value = message.message;
      finishStart();
    }
    if (message.type === "room_update" && message.room) {
      // 房间成员变化由服务端主动推送，立即刷新右侧玩家列表。
      room.value = message.room;
    }
    if (message.maze) state.maze = message.maze;
    if (message.type === "round_start") {
      roundRevealSpawn = message.spawns?.find((spawn) => spawn.id === playerId.value) || null;
      roundRevealPhaseDurationMs = Math.max(100, Number(message.revealPhaseDurationMs) || 600);
      roundRevealStartedAt = performance.now();
      keys.w = false;
      keys.s = false;
      fire = false;
      placeTrap = false;
      renderBullets = [];
      pickupPreview = null;
      pickupBursts = [];
      state.pickups = [];
      wifiEmitters.clear();
      state.bullets = [];
      state.traps = [];
      state.lasers = [];
    }
    if (message.type === "state") {
      const now = performance.now();
      const old = new Map(renderPlayers.map((player) => [player.id, player]));
      renderPlayers = message.players.map((player) => {
        const previous = old.get(player.id) || player;
        return { ...player, fromX: previous.x, fromY: previous.y, fromAngle: previous.angle, targetX: player.x, targetY: player.y, targetAngle: player.angle, receivedAt: now };
      });
      lastSnapshotAt = now;
      state.players = renderPlayers;
      state.pickups = message.pickups;
      pickupPreview = message.pickupPreview ? { ...message.pickupPreview, receivedAt: now } : null;
      state.traps = message.traps || [];
      state.laserAims = message.laserAims || [];
    }
    if (message.type === "pickup_spawn") {
      const { pickup } = message;
      if (pickupPreview?.id === pickup.id) pickupPreview = null;
      state.pickups.push(pickup);
      pickupBursts.push({ x: pickup.x, y: pickup.y, started: performance.now() });
    }
    if (message.type === "lasers") {
      state.lasers = message.beams || [];
    }
    if (message.type === "laser_aims") {
      state.laserAims = message.aims || [];
    }
    if (message.type === "projectiles") {
      const now = performance.now();
      const oldBullets = new Map(renderBullets.map((bullet) => [bullet.id, bullet]));
      renderBullets = message.bullets.map((bullet) => {
        const previous = oldBullets.get(bullet.id);
        const bounced = previous && bullet.bounces !== previous.bounces;
        const missile = bullet.kind === "wifi" || bullet.kind === "tracking";
        return {
          ...bullet,
          ...(missile ? missileHeadingSnapshot(bullet, previous, now) : {}),
          fromX: bounced ? bullet.x : (previous?.targetX ?? bullet.x),
          fromY: bounced ? bullet.y : (previous?.targetY ?? bullet.y),
          targetX: bullet.x,
          targetY: bullet.y,
          receivedAt: now,
        };
      });
      state.bullets = renderBullets;
    }
    if (message.type === "hit") {
      renderBullets = renderBullets.filter((bullet) => bullet.id !== message.bulletId);
      state.bullets = renderBullets;
      renderPlayers = renderPlayers.map((player) => (player.id === message.victimId ? { ...player, alive: false } : player));
      state.players = renderPlayers;
      state.explosions.push({ x: message.x, y: message.y, started: performance.now() });
      setTimeout(() => state.explosions.shift(), 550);
    }
    if (message.type === "bullet_removed") {
      renderBullets = renderBullets.filter((bullet) => bullet.id !== message.bulletId);
      state.bullets = renderBullets;
    }
  };
}
function finishStart() {
  clearTimeout(startTimer);
  startPending.value = false;
}
function requestStart(type) {
  notice.value = "";
  if (socket?.readyState !== 1) {
    notice.value = "连接尚未就绪，请等待连接成功后重试";
    return;
  }
  if (startPending.value) return;
  startPending.value = true;
  socket.send(JSON.stringify({ type }));
  startTimer = setTimeout(() => {
    notice.value = "开局请求未收到回复，请确认前端连接的是更新后的后端，并重启后端后重试";
    finishStart();
  }, 5000);
}
function start() {
  requestStart("start");
}
function startSolo() {
  requestStart("start_solo");
}
function getView() {
  const maze = state.maze;
  if (!canvas.value || !maze) return null;
  const width = canvas.value.clientWidth,
    height = canvas.value.clientHeight;
  if (isLargeMap.value) {
    // 大地图贴画布顶部绘制，底部空白留给 HUD 区域。
    const scale = Math.min((width - 16) / maze.width, (height - 16) / maze.height);
    return { scale, ox: (width - maze.width * scale) / 2, oy: (height - maze.height * scale) / 2 };
  }
  const scale = Math.min((width - 32) / maze.width, (height - 32) / maze.height);
  return { scale, ox: (width - maze.width * scale) / 2, oy: (height - maze.height * scale) / 2 };
}
function aim(event) {
  const view = getView();
  if (!view) return;
  const rect = canvas.value.getBoundingClientRect();
  mouse = { x: (event.clientX - rect.left - view.ox) / view.scale, y: (event.clientY - rect.top - view.oy) / view.scale };
  hasMouse = true;
}
function key(value, down, repeat = false) {
  if (value === "tab" && isLargeMap.value) {
    scoreboardOpen.value = down;
    return;
  }
  if (roundRevealStartedAt && performance.now() - roundRevealStartedAt < roundRevealPhaseDurationMs * 3) return;
  if (value === "w" || value === "s") keys[value] = down;
  if (value === "e" && down && !repeat) placeTrap = true;
}
// 开局遮罩动画
function drawRoundReveal(now) {
  const mask = roundMask.value;
  if (!mask || !roundRevealStartedAt || !roundRevealSpawn || !state.maze) return;
  const elapsed = now - roundRevealStartedAt;
  const totalDuration = roundRevealPhaseDurationMs * 3;
  if (elapsed >= totalDuration) {
    roundRevealSpawn = null;
    mask.style.display = "none";
    if (roundRevealRing.value) roundRevealRing.value.style.display = "none";
    return;
  }

  const rect = canvas.value.getBoundingClientRect();
  const wrapperRect = canvas.value.parentElement.getBoundingClientRect();
  const view = getView();
  if (!view) return;
  const centerX = rect.left - wrapperRect.left + view.ox + roundRevealSpawn.x * view.scale;
  const centerY = rect.top - wrapperRect.top + view.oy + roundRevealSpawn.y * view.scale;
  const farthestCorner = Math.max(
    Math.hypot(centerX, centerY),
    Math.hypot(rect.width - centerX, centerY),
    Math.hypot(centerX, rect.height - centerY),
    Math.hypot(rect.width - centerX, rect.height - centerY),
  );
  const maxRadius = farthestCorner + 2;
  const openRadius = Math.max(52, Math.min(86, Math.min(rect.width, rect.height) * 0.14));
  const phase = elapsed / roundRevealPhaseDurationMs;
  const cubicEase = (value) => value * value * (3 - 2 * value);
  let radius;
  if (phase < 1) radius = maxRadius - (maxRadius - openRadius) * cubicEase(phase);
  else if (phase < 2) radius = openRadius;
  else radius = openRadius + (maxRadius - openRadius) * cubicEase(phase - 2);

  const innerRadius = Math.max(0, radius - 2);
  const maskImage = `radial-gradient(circle ${radius}px at ${centerX}px ${centerY}px, transparent 0, transparent ${innerRadius}px, #000 ${radius}px)`;
  mask.style.display = "block";
  mask.style.maskImage = maskImage;
  mask.style.webkitMaskImage = maskImage;
  if (roundRevealRing.value) {
    const ring = roundRevealRing.value;
    ring.style.display = "block";
    ring.style.left = `${centerX - radius}px`;
    ring.style.top = `${centerY - radius}px`;
    ring.style.width = `${radius * 2}px`;
    ring.style.height = `${radius * 2}px`;
  }
}
function shortestAngleDelta(from, to) {
  const delta = to - from;
  return Math.atan2(Math.sin(delta), Math.cos(delta));
}
function missileHeadingSnapshot(bullet, previous, now) {
  const targetHeading = bullet.vx || bullet.vy ? Math.atan2(bullet.vy, bullet.vx) : (previous?.targetHeading ?? bullet.angle ?? 0);
  if (previous && Math.abs(shortestAngleDelta(previous.targetHeading, targetHeading)) < 1e-6) {
    const { heading, fromHeading, headingStartedAt } = previous;
    return { heading, fromHeading, targetHeading, headingStartedAt };
  }
  const heading = previous?.heading ?? targetHeading;
  return { heading, fromHeading: heading, targetHeading, headingStartedAt: now };
}
function updateInterpolation(now) {
  const playerBlend = Math.max(0, Math.min(1, (now - lastSnapshotAt) / 115));
  for (const player of renderPlayers) {
    player.x = player.fromX + (player.targetX - player.fromX) * playerBlend;
    player.y = player.fromY + (player.targetY - player.fromY) * playerBlend;
    player.angle = player.fromAngle + shortestAngleDelta(player.fromAngle, player.targetAngle) * playerBlend;
  }
  for (const bullet of renderBullets) {
    const blend = Math.max(0, Math.min(1, (now - bullet.receivedAt) / 33));
    bullet.x = bullet.fromX + (bullet.targetX - bullet.fromX) * blend;
    bullet.y = bullet.fromY + (bullet.targetY - bullet.fromY) * blend;
    if (bullet.headingStartedAt !== undefined) {
      const turnBlend = Math.max(0, Math.min(1, (now - bullet.headingStartedAt) / MISSILE_TURN_MS));
      bullet.heading = bullet.fromHeading + shortestAngleDelta(bullet.fromHeading, bullet.targetHeading) * turnBlend;
    }
  }
  state.players = renderPlayers;
  state.bullets = renderBullets;
}
// 道具生成特效
function drawPickupEffects(ctx, view, now) {
  pickupBursts = pickupBursts.filter(({ started }) => now - started < PICKUP_BURST_LIFE);
  if (room.value?.status !== "playing" || (!pickupPreview && !pickupBursts.length)) return;

  ctx.save();
  ctx.beginPath();
  ctx.rect(view.ox, view.oy, state.maze.width * view.scale, state.maze.height * view.scale);
  ctx.clip();
  ctx.strokeStyle = "#007d8b";
  ctx.lineWidth = Math.max(2, view.scale * 0.025);
  ctx.lineCap = "round";
  if (pickupPreview) {
    const { x, y, duration, remaining, receivedAt } = pickupPreview;
    const progress = Math.max(0, Math.min(1, 1 - (remaining - (now - receivedAt) / 1000) / duration));
    const radius = (0.23 + 0.26 * (1 - progress)) * view.scale;
    ctx.globalAlpha = progress;
    ctx.setLineDash([radius * 0.36, radius * 0.164]);
    ctx.beginPath();
    ctx.arc(view.ox + x * view.scale, view.oy + y * view.scale, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  for (const { x, y, started } of pickupBursts) {
    const progress = (now - started) / PICKUP_BURST_LIFE;
    ctx.globalAlpha = (1 - progress) ** 2;
    ctx.beginPath();
    ctx.arc(view.ox + x * view.scale, view.oy + y * view.scale, (0.23 + 0.51 * progress) * view.scale, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}
// WIFI弹坦克特效
function drawWifiPulses(ctx, view, now) {
  const guiding = room.value?.status === "playing" ? new Set(renderBullets.filter((bullet) => bullet.wifiGuided).map((bullet) => bullet.ownerId)) : new Set();
  ctx.save();
  ctx.beginPath();
  ctx.rect(view.ox, view.oy, state.maze.width * view.scale, state.maze.height * view.scale);
  ctx.clip();
  ctx.strokeStyle = "#168c9e";
  ctx.lineWidth = Math.max(1, view.scale * 0.024);
  for (const player of renderPlayers) {
    if (!player.alive) {
      wifiEmitters.delete(player.id);
      continue;
    }
    let emitter = wifiEmitters.get(player.id);
    if (!emitter && guiding.has(player.id)) {
      emitter = { lastPulse: -Infinity, pulses: [] };
      wifiEmitters.set(player.id, emitter);
    }
    if (!emitter) continue;
    if (guiding.has(player.id) && now - emitter.lastPulse >= WIFI_PULSE_INTERVAL) {
      emitter.lastPulse = now;
      emitter.pulses.push(now);
    }
    emitter.pulses = emitter.pulses.filter((started) => now - started < WIFI_PULSE_LIFE);
    if (!emitter.pulses.length) wifiEmitters.delete(player.id);
    for (const started of emitter.pulses) {
      const progress = (now - started) / WIFI_PULSE_LIFE;
      ctx.globalAlpha = 0.65 * (1 - progress);
      ctx.beginPath();
      ctx.arc(view.ox + player.x * view.scale, view.oy + player.y * view.scale, view.scale * (0.15 + 0.6 * progress), 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.restore();
}
function draw() {
  const el = canvas.value;
  if (!el) return;
  const now = performance.now();
  updateInterpolation(now);
  const ctx = el.getContext("2d"),
    dpr = window.devicePixelRatio || 1,
    width = el.clientWidth,
    height = el.clientHeight;
  if (el.width !== width * dpr) {
    el.width = width * dpr;
    el.height = height * dpr;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#f7f8f5";
  ctx.fillRect(0, 0, width, height);
  const maze = state.maze;
  drawRoundReveal(now);
  if (!maze) {
    ctx.fillStyle = "#6f7b80";
    ctx.font = "14px monospace";
    ctx.fillText("CONNECTING TO ARENA…", 24, 40);
    frame = requestAnimationFrame(draw);
    return;
  }
  const view = getView();
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(view.ox, view.oy, maze.width * view.scale, maze.height * view.scale);
  drawPickupEffects(ctx, view, now);
  drawWifiPulses(ctx, view, now);
  ctx.strokeStyle = "#273036";
  ctx.lineWidth = Math.max(2, view.scale * 0.055);
  ctx.lineCap = "square";
  ctx.beginPath();
  for (const wall of maze.walls || []) {
    ctx.moveTo(view.ox + wall.x1 * view.scale, view.oy + wall.y1 * view.scale);
    ctx.lineTo(view.ox + wall.x2 * view.scale, view.oy + wall.y2 * view.scale);
  }
  ctx.stroke();
  state.explosions.forEach((explosion) => {
    const age = (performance.now() - explosion.started) / 550;
    ctx.strokeStyle = "#e58b45";
    ctx.globalAlpha = 1 - age;
    ctx.beginPath();
    ctx.arc(view.ox + explosion.x * view.scale, view.oy + explosion.y * view.scale, view.scale * (0.2 + age * 0.65), 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
  });
  state.lasers.forEach((laser) => {
    ctx.save();
    ctx.globalAlpha = laser.alpha ?? 1;
    ctx.strokeStyle = "#f04444";
    ctx.lineWidth = Math.max(2, view.scale * 0.035);
    ctx.lineCap = "round";
    ctx.beginPath();
    for (const segment of laser.segments) {
      ctx.moveTo(view.ox + segment.x1 * view.scale, view.oy + segment.y1 * view.scale);
      ctx.lineTo(view.ox + segment.x2 * view.scale, view.oy + segment.y2 * view.scale);
    }
    ctx.stroke();
    ctx.restore();
  });
  state.pickups.forEach((pickup) => {
    const image = pickupImages.get(pickup.type);
    const size = view.scale * 0.42;
    if (image?.complete && image.naturalWidth) {
      ctx.drawImage(image, view.ox + pickup.x * view.scale - size / 2, view.oy + pickup.y * view.scale - size / 2, size, size);
    } else {
      ctx.fillStyle = "#d66b36";
      ctx.beginPath();
      ctx.arc(view.ox + pickup.x * view.scale, view.oy + pickup.y * view.scale, size * 0.35, 0, Math.PI * 2);
      ctx.fill();
    }
  });
  state.traps.forEach((trap) => {
    const image = pickupImages.get("trap");
    if (!image?.complete || !image.naturalWidth) return;
    const size = view.scale * 0.35;
    ctx.save();
    ctx.globalAlpha = trap.opacity;
    ctx.drawImage(image, view.ox + trap.x * view.scale - size / 2, view.oy + trap.y * view.scale - size / 2, size, size);
    ctx.restore();
  });
  state.bullets.forEach((bullet) => {
    const x = view.ox + bullet.x * view.scale;
    const y = view.oy + bullet.y * view.scale;
    if (bullet.kind === "shard") {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(bullet.angle || Math.atan2(bullet.vy, bullet.vx));
      ctx.fillStyle = "#e95d8e";
      ctx.beginPath();
      ctx.moveTo(view.scale * 0.065, 0);
      ctx.lineTo(-view.scale * 0.04, -view.scale * 0.035);
      ctx.lineTo(-view.scale * 0.03, view.scale * 0.04);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
      return;
    }
    if (bullet.kind === "wifi" || bullet.kind === "tracking") {
      const image = missileImages.get(bullet.kind);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(bullet.heading);
      if (image?.complete && image.naturalWidth) {
        const width = view.scale * (bullet.kind === "wifi" ? 0.3 : 0.33);
        const height = (width * image.naturalHeight) / image.naturalWidth;
        ctx.drawImage(image, -width / 2, -height / 2, width, height);
      } else {
        ctx.fillStyle = bullet.kind === "wifi" ? "#2499ac" : "#69a444";
        const width = view.scale * 0.22;
        const height = view.scale * 0.09;
        ctx.beginPath();
        ctx.roundRect(-width / 2, -height / 2, width, height, height / 2);
        ctx.fill();
      }
      ctx.restore();
      return;
    }
    ctx.fillStyle = bullet.kind === "fragmentBomb" ? "#e95d8e" : "#4a4a4a";
    ctx.beginPath();
    ctx.arc(x, y, view.scale * (bullet.kind === "fragmentBomb" ? 0.085 : bullet.kind === "gatling" ? 0.025 : 0.045), 0, Math.PI * 2);
    ctx.fill();
  });
  renderPlayers.forEach((player) => {
    if (!player.alive) return;
    const centerX = view.ox + player.x * view.scale;
    const centerY = view.oy + player.y * view.scale;
    if (player.weapon === "laser") {
      ctx.save();
      ctx.strokeStyle = "rgba(235, 73, 69, 0.75)";
      ctx.lineWidth = Math.max(1, view.scale * 0.018);
      ctx.setLineDash([view.scale * 0.09, view.scale * 0.07]);
      ctx.beginPath();
      for (const segment of state.laserAims.find((aim) => aim.id === player.id)?.segments || []) {
        ctx.moveTo(view.ox + segment.x1 * view.scale, view.oy + segment.y1 * view.scale);
        ctx.lineTo(view.ox + segment.x2 * view.scale, view.oy + segment.y2 * view.scale);
      }
      ctx.stroke();
      ctx.restore();
    }
    ctx.save();
    ctx.translate(centerX, centerY);
    ctx.rotate(player.angle);
    ctx.fillStyle = player.color || (player.id === playerId.value ? "#d1a82d" : "#bd5148");
    ctx.fillRect(-view.scale * 0.18, -view.scale * 0.13, view.scale * 0.36, view.scale * 0.26);
    ctx.fillStyle = "#293238";
    ctx.fillRect(0, -view.scale * 0.035, view.scale * 0.24, view.scale * 0.07);
    ctx.restore();

    const labelY = view.oy + player.y * view.scale - view.scale * 0.21;
    const fontSize = Math.max(10, Math.min(14, view.scale * 0.14));
    ctx.save();
    ctx.font = `600 ${fontSize}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const labelWidth = ctx.measureText(player.username).width + 10;
    ctx.fillStyle = "rgba(255, 255, 255, 0.5)";
    ctx.fillRect(centerX - labelWidth / 2, labelY - fontSize * 0.72, labelWidth, fontSize * 1.45);
    ctx.strokeStyle = player.color || "#59636a";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(centerX - labelWidth / 2, labelY - fontSize * 0.72, labelWidth, fontSize * 1.45);
    ctx.fillStyle = player.color || "#293238";
    ctx.fillText(player.username, centerX, labelY);
    ctx.restore();
  });
  frame = requestAnimationFrame(draw);
}
onMounted(() => {
  const assetBase = `${(config.app.baseURL || "/").replace(/\/?$/, "/")}assets`;
  for (const [type, asset] of Object.entries({
    laser: "laser",
    fragmentBomb: "fragment-bomb",
    wifi: "wifi-shell",
    gatling: "gatling",
    tracking: "tracking-missile",
    trap: "trap-mine",
  })) {
    const image = new Image();
    image.src = `${assetBase}/pickups/${asset}.svg`;
    pickupImages.set(type, image);
  }
  for (const [kind, asset] of Object.entries({ wifi: "wifi-shell", tracking: "tracking-missile" })) {
    const image = new Image();
    image.src = `${assetBase}/projectiles/${asset}.svg`;
    missileImages.set(kind, image);
  }
  connect();
  const down = (event) => {
      if (event.key === "Tab" && isLargeMap.value) event.preventDefault();
      key(event.key.toLowerCase(), true, event.repeat);
    },
    up = (event) => {
      if (event.key === "Tab" && isLargeMap.value) event.preventDefault();
      key(event.key.toLowerCase(), false, event.repeat);
    };
  const releaseFire = () => {
    fire = false;
  };
  const trackMouseOutsideCanvas = (event) => {
    if (event.target !== canvas.value && renderBullets.some((bullet) => bullet.wifiGuided && bullet.ownerId === playerId.value)) aim(event);
  };
  const releaseOnBlur = () => {
    fire = false;
    keys.w = false;
    keys.s = false;
    scoreboardOpen.value = false;
  };
  window.addEventListener("keydown", down);
  window.addEventListener("keyup", up);
  window.addEventListener("mouseup", releaseFire);
  window.addEventListener("mousemove", trackMouseOutsideCanvas);
  window.addEventListener("blur", releaseOnBlur);
  frame = requestAnimationFrame(draw);
  const timer = setInterval(send, 50);
  onUnmounted(() => {
    clearTimeout(startTimer);
    clearInterval(timer);
    cancelAnimationFrame(frame);
    window.removeEventListener("keydown", down);
    window.removeEventListener("keyup", up);
    window.removeEventListener("mouseup", releaseFire);
    window.removeEventListener("mousemove", trackMouseOutsideCanvas);
    window.removeEventListener("blur", releaseOnBlur);
    socket?.close();
  });
});
</script>
<template>
  <section :class="['arena-layout', { 'large-map-layout': isLargeMap }]">
    <div class="canvas-wrap">
      <canvas
        ref="canvas"
        @mousemove="aim"
        @mousedown="
          aim($event);
          fire = true;
        "
        @mouseup="fire = false"
      ></canvas>
      <!-- <div class="canvas-hint">W / S 移动 · 鼠标瞄准 · 按住左键攻击 · E 放置陷阱</div> -->
      <div ref="roundMask" class="round-reveal-mask" aria-hidden="true"></div>
      <div ref="roundRevealRing" class="round-reveal-ring" aria-hidden="true"></div>
    </div>
    <aside v-show="scoreboardVisible" :class="['scoreboard', { 'large-map-scoreboard': isLargeMap }]">
      <div class="connection"><span :class="['status-dot', { offline: !connected }]" /> {{ connected ? "已连接" : "连接中" }}</div>
      <div class="round-label">
        ROUND {{ room?.round || 0 }} <span>{{ room?.status || "WAITING" }}</span>
      </div>
      <div class="stat-head"><span>玩家</span><span>击杀</span><span>死亡</span><span>K/D</span></div>
      <div class="players">
        <article v-for="player in room?.players || []" :key="player.id" :class="{ mine: player.id === playerId }">
          <span class="player-color" :style="{ backgroundColor: player.color }"></span>
          <div class="player-name">
            <strong>{{ player.username }} <i v-if="player.id === room?.ownerId">主</i><i v-if="player.fake">测</i></strong
            ><small
              >{{ player.connected ? "在线" : "离线"
              }}<template v-if="player.weapon && player.weapon !== 'normal'"> · {{ weaponNames[player.weapon] }} x{{ player.weaponAmmo }}</template
              ><template v-if="player.trapAmmo"> · 地雷 x{{ player.trapAmmo }}</template></small
            >
          </div>
          <b class="player-stat">{{ player.kills || 0 }}</b
          ><b class="player-stat">{{ player.deaths || 0 }}</b
          ><b class="player-stat kd">{{ player.kd ?? 0 }}</b>
        </article>
      </div>
      <button v-if="isOwner && room?.status === 'waiting'" class="primary-button" :disabled="!connected || startPending" @click="start">
        {{ startPending ? "正在开始…" : "开始游戏 →" }}
      </button>
      <DevOnly>
        <button v-if="isOwner && room?.status === 'waiting'" class="primary-button" :disabled="!connected || startPending" @click="startSolo">
          {{ startPending ? "正在开始…" : "开始单人测试 →" }}
        </button>
        <button
          v-if="isOwner && ['waiting', 'playing'].includes(room?.status)"
          class="outline-button small"
          :disabled="!connected || (room?.players || []).filter((player) => player.fake).length >= 40"
          @click="socket?.send(JSON.stringify({ type: 'spawn_fake_player' }))"
        >
          添加假玩家（{{ (room?.players || []).filter((player) => player.fake).length }}/40）
        </button>
      </DevOnly>
      <p v-if="notice" class="error" role="alert">{{ notice }}</p>
      <div v-if="room?.status === 'waiting'" class="waiting-note">等待房主开始这一回合</div>
      <div class="rules-mini">
        <b>战场规则</b>
        <span>炮弹最多存在 10 秒</span>
        <span>每人最多 5 颗炮弹</span>
        <span>击败玩家 +1 分</span>
        <span>W / S 移动 · 鼠标瞄准</span>
        <span>按住左键攻击 · E 放置陷阱</span>
      </div>
    </aside>
    <div v-if="isLargeMap" class="large-map-hud" aria-label="当前装备">
      <div class="hud-item">
        <img
          v-if="myPlayer?.weapon && myPlayer.weapon !== 'normal'"
          :src="`${(config.app.baseURL || '/').replace(/\/?$/, '/')}assets/pickups/${{ fragmentBomb: 'fragment-bomb', wifi: 'wifi-shell', tracking: 'tracking-missile' }[myPlayer.weapon] || myPlayer.weapon}.svg`"
          :alt="weaponNames[myPlayer.weapon] || myPlayer.weapon"
        />
        <span class="hud-copy"
          ><small>当前武器</small
          ><strong
            >{{ weaponNames[myPlayer?.weapon] || "标准炮弹" }}<template v-if="myPlayer?.weapon && myPlayer.weapon !== 'normal'"> × {{ myPlayer.weaponAmmo || 0 }}</template></strong
          ></span
        >
      </div>
      <div class="hud-divider"></div>
      <div class="hud-item">
        <img :src="`${(config.app.baseURL || '/').replace(/\/?$/, '/')}assets/pickups/trap-mine.svg`" alt="陷阱" />
        <span class="hud-copy"
          ><small>陷阱 · E 放置</small><strong>× {{ myPlayer?.trapAmmo || 0 }}</strong></span
        >
      </div>
      <span class="hud-tab-hint">按住 TAB 查看计分板</span>
    </div>
    <NuxtLink v-if="isLargeMap" class="large-map-exit" to="/">退出房间</NuxtLink>
  </section>
</template>
<style>
.round-reveal-mask {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: none;
  background: #fff;
  pointer-events: none;
}
.round-reveal-ring {
  position: absolute;
  z-index: 5;
  display: none;
  border: 2px solid rgba(112, 124, 130, 0.9);
  border-radius: 50%;
  box-shadow:
    0 0 0 1px rgba(255, 255, 255, 0.95),
    0 0 12px rgba(80, 94, 100, 0.38);
  pointer-events: none;
}

.arena-layout {
  max-width: 1600px;
  padding-left: 4vw;
  padding-right: 4vw;
}

.arena-layout.large-map-layout {
  position: fixed;
  z-index: 20;
  inset: 0;
  width: 100vw;
  height: 100dvh;
  max-width: none;
  min-height: 0;
  display: block;
  margin: 0;
  padding: 0;
  background: #eef1ef;
}
.large-map-layout .canvas-wrap {
  position: absolute;
  inset: 0 0 78px;
  min-height: 0;
  border: 0;
}
.large-map-layout canvas {
  width: 100%;
  height: 100%;
  min-height: 0;
}
.large-map-layout .large-map-scoreboard {
  position: absolute;
  z-index: 8;
  top: 16px;
  right: 16px;
  width: min(420px, calc(100vw - 32px));
  height: min(900px, calc(100dvh - 96px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 18px 22px;
  border: 1px solid rgba(73, 87, 92, 0.25);
  background: rgba(250, 252, 250, 0.96);
  box-shadow: 0 12px 42px rgba(24, 34, 38, 0.2);
  color: #222c30;
}
.large-map-layout .large-map-scoreboard .connection {
  margin-bottom: 14px;
}
.large-map-layout .large-map-scoreboard .players {
  flex: 1 1 auto;
  min-height: 0;
  max-height: none;
  overflow-y: auto;
}
.large-map-hud {
  position: absolute;
  z-index: 7;
  left: 50%;
  bottom: 14px;
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 54px;
  padding: 8px 14px;
  transform: translateX(-50%);
  border: 1px solid rgba(73, 87, 92, 0.2);
  background: rgba(250, 252, 250, 0.82);
  box-shadow: 0 4px 16px rgba(24, 34, 38, 0.1);
  backdrop-filter: blur(6px);
  color: #222c30;
}
.large-map-exit {
  position: absolute;
  z-index: 9;
  right: 18px;
  bottom: 14px;
  padding: 11px 16px;
  border: 1px solid rgba(73, 87, 92, 0.25);
  background: rgba(250, 252, 250, 0.9);
  color: #39474c;
  font-size: 13px;
  text-decoration: none;
  backdrop-filter: blur(6px);
}
.large-map-exit:hover {
  background: #fff;
  color: #a3422e;
}
.hud-item {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.hud-item img {
  width: 34px;
  height: 34px;
  object-fit: contain;
}
.hud-copy {
  display: grid;
  gap: 2px;
}
.hud-copy small,
.hud-tab-hint {
  color: #69777d;
  font-size: 12px;
}
.hud-copy strong {
  color: #222c30;
  font-size: 13px;
  white-space: nowrap;
}
.hud-divider {
  width: 1px;
  height: 34px;
  background: #d5dcda;
}
.hud-tab-hint {
  padding-left: 4px;
  white-space: nowrap;
}

@media (max-width: 800px) {
  .arena-layout {
    padding-left: 5vw;
    padding-right: 5vw;
  }
  .arena-layout.large-map-layout {
    padding: 0;
  }
  .large-map-hud {
    gap: 9px;
    min-height: 50px;
    padding: 6px 10px;
  }
  .hud-item img {
    width: 28px;
    height: 28px;
  }
  .hud-tab-hint {
    display: none;
  }
  .large-map-exit {
    right: 10px;
    padding: 9px 12px;
  }
}
</style>
