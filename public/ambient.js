const PALETTE = {
  light: {
    main: [29, 28, 23],
    accent: [239, 106, 69],
    bright: [240, 166, 79],
    tailOld: [230, 108, 76],
    tailNew: [235, 162, 77],
  },
  dark: {
    main: [255, 246, 228],
    accent: [246, 190, 114],
    bright: [255, 238, 201],
    tailOld: [210, 116, 74],
    tailNew: [255, 224, 158],
  },
};

const TAU = Math.PI * 2;
const TRAIL_LIFETIME = 300;
const MAX_TRAIL_POINTS = 26;

function mixChannel(left, right, amount) {
  return left + (right - left) * amount;
}

function smoothstep(amount) {
  const clamped = Math.min(1, Math.max(0, amount));
  return clamped * clamped * (3 - 2 * clamped);
}

export function initAmbientCursor() {
  const canvas = document.querySelector("#ambient-canvas");
  if (!(canvas instanceof HTMLCanvasElement)) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const state = {
    enabled: false,
    visible: false,
    x: window.innerWidth / 2,
    y: window.innerHeight / 2,
    targetX: window.innerWidth / 2,
    targetY: window.innerHeight / 2,
    lastX: window.innerWidth / 2,
    lastY: window.innerHeight / 2,
    speed: 0,
    lastMove: 0,
    idleAlpha: 0,
    themeMix: 0,
    dpr: 1,
    width: window.innerWidth,
    height: window.innerHeight,
    points: [],
    ripples: [],
    raf: 0,
    lastFrame: 0,
  };

  function sizeCanvas() {
    state.dpr = Math.min(2, window.devicePixelRatio || 1);
    state.width = window.innerWidth;
    state.height = window.innerHeight;
    canvas.width = Math.round(state.width * state.dpr);
    canvas.height = Math.round(state.height * state.dpr);
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  }

  function themeAt(x, y) {
    const under = document.elementFromPoint(x, y);
    return under?.closest?.(".insight-shell, .control-card") ? 1 : 0;
  }

  function themedColor(key, alpha = 1, mix = state.themeMix) {
    const light = PALETTE.light[key];
    const dark = PALETTE.dark[key];
    const r = Math.round(mixChannel(light[0], dark[0], mix));
    const g = Math.round(mixChannel(light[1], dark[1], mix));
    const b = Math.round(mixChannel(light[2], dark[2], mix));
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function themeColorFor(theme, key, alpha = 1) {
    const rgb = (theme ? PALETTE.dark : PALETTE.light)[key];
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
  }

  function smoothPath(points) {
    if (points.length === 0) return;
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    if (points.length === 1) return;
    for (let index = 1; index < points.length - 1; index += 1) {
      const current = points[index];
      const next = points[index + 1];
      const midX = (current.x + next.x) / 2;
      const midY = (current.y + next.y) / 2;
      ctx.quadraticCurveTo(current.x, current.y, midX, midY);
    }
    const last = points[points.length - 1];
    ctx.quadraticCurveTo(last.x, last.y, last.x, last.y);
  }

  function drawTrail(now) {
    if (state.points.length < 2) return;
    const livePoints = state.points.filter((point) => now - point.t < TRAIL_LIFETIME);
    state.points = livePoints;
    const points = [...livePoints];
    const head = points[points.length - 1];
    if (!head || Math.hypot(head.x - state.x, head.y - state.y) > 0.3) {
      points.push({ x: state.x, y: state.y, t: now });
    }
    if (points.length < 2) return;

    // Soft outer glow: a slow, wide stroke under the tapered ribbon.
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    smoothPath(points);
    ctx.strokeStyle = themedColor("accent", 0.24 * state.idleAlpha);
    ctx.lineWidth = 10;
    ctx.shadowColor = themedColor("accent", 0.55);
    ctx.shadowBlur = 16;
    ctx.stroke();
    ctx.restore();

    // Tapered comet body: oldest → newest, ever brighter and thicker.
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let index = 0; index < points.length - 1; index += 1) {
      const start = points[index];
      const end = points[index + 1];
      const age = Math.max(0, 1 - (now - end.t) / TRAIL_LIFETIME);
      const progress = (index + 1) / (points.length - 1);
      const fade = Math.min(age, 0.15 + progress);
      const width = 0.4 + 6.4 * Math.pow(progress, 1.7);
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
      ctx.lineCap = "round";
      ctx.lineWidth = width;
      ctx.strokeStyle = themedColor(
        progress < 0.45 ? "tailOld" : "tailNew",
        (0.07 + 0.54 * Math.pow(progress, 1.7)) * fade * state.idleAlpha,
      );
      ctx.stroke();
    }
    ctx.restore();

    // A fine, bright filament along the final third gives the tail a liquid edge.
    const coreStart = Math.max(0, points.length - 10);
    const corePoints = points.slice(coreStart);
    if (corePoints.length > 1) {
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      smoothPath(corePoints);
      ctx.strokeStyle = themedColor("bright", 0.88 * state.idleAlpha);
      ctx.lineWidth = 1.5;
      ctx.shadowColor = themedColor("bright", 0.65);
      ctx.shadowBlur = 8;
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawHead(now) {
    if (state.idleAlpha < 0.01) return;
    const { x, y } = state;
    const alpha = state.idleAlpha;
    const radius = 10.5 + Math.min(2, state.speed * 0.16);
    const accent = themedColor("accent", 1);

    ctx.save();
    // Warm breathing aura, kept gentle so it never fights the page.
    const halo = ctx.createRadialGradient(x, y, 0, x, y, 34);
    halo.addColorStop(0, themedColor("accent", 0.18 * alpha));
    halo.addColorStop(0.45, themedColor("accent", 0.07 * alpha));
    halo.addColorStop(1, themedColor("accent", 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(x, y, 34, 0, TAU);
    ctx.fill();

    // Fine reticle ring.
    ctx.strokeStyle = themedColor("main", 0.82 * alpha);
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, TAU);
    ctx.stroke();

    // A moving accent arc and satellite make the resting cursor feel alive.
    const arcStart = now * 0.0018;
    ctx.strokeStyle = accent;
    ctx.globalAlpha = 0.72 * alpha;
    ctx.lineWidth = 1.6;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(x, y, radius, arcStart, arcStart + 0.74);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const satelliteAngle = -now * 0.00225 + 0.9;
    const satelliteX = x + Math.cos(satelliteAngle) * (radius + 4.2);
    const satelliteY = y + Math.sin(satelliteAngle) * (radius + 4.2);
    ctx.fillStyle = themedColor("bright", alpha);
    ctx.shadowColor = accent;
    ctx.shadowBlur = 9;
    ctx.beginPath();
    ctx.arc(satelliteX, satelliteY, 1.65, 0, TAU);
    ctx.fill();
    ctx.shadowBlur = 0;

    // Bright centre point.
    ctx.fillStyle = themedColor("main", 0.95 * alpha);
    ctx.beginPath();
    ctx.arc(x, y, 2.15, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  function drawRipples(now) {
    if (state.ripples.length === 0) return;
    for (const ripple of state.ripples) {
      const progress = (now - ripple.start) / ripple.duration;
      if (progress >= 1) continue;
      const eased = 1 - Math.pow(1 - Math.min(1, progress), 3);
      const fade = Math.pow(1 - Math.min(1, progress), 1.35);
      const theme = ripple.theme;
      const radius = 13 + 47 * eased;

      ctx.save();
      ctx.translate(ripple.x, ripple.y);

      // Halo.
      const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, radius * 1.5);
      halo.addColorStop(0, themeColorFor(theme, "accent", 0.15 * fade));
      halo.addColorStop(0.42, themeColorFor(theme, "accent", 0.07 * fade));
      halo.addColorStop(1, themeColorFor(theme, "accent", 0));
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(0, 0, radius * 1.5, 0, TAU);
      ctx.fill();

      // Thin crosshair glints.
      ctx.globalAlpha = 1;
      ctx.strokeStyle = themeColorFor(theme, "main", 0.2 * fade);
      ctx.lineWidth = 1;
      const beam = radius * 1.72;
      ctx.beginPath();
      ctx.moveTo(-beam, 0);
      ctx.lineTo(beam, 0);
      ctx.moveTo(0, -beam);
      ctx.lineTo(0, beam);
      ctx.stroke();

      // Reticle ring and an inner echo.
      ctx.strokeStyle = themeColorFor(theme, "main", 0.58 * fade);
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, TAU);
      ctx.stroke();
      ctx.strokeStyle = themeColorFor(theme, "main", 0.3 * fade);
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.arc(0, 0, radius * 0.62, 0, TAU);
      ctx.stroke();

      // Compass ticks around the ring, like an observatory dial.
      const tickCount = 40;
      const tickRotation = progress * 0.34;
      ctx.strokeStyle = themeColorFor(theme, "main", 0.62 * fade);
      ctx.lineWidth = 1;
      ctx.lineCap = "round";
      for (let index = 0; index < tickCount; index += 1) {
        const angle = (index / tickCount) * TAU + tickRotation;
        const major = index % 5 === 0;
        const inner = radius + 3.5;
        const outer = inner + (major ? 8.5 : 4.3) * (0.6 + 0.4 * eased);
        ctx.beginPath();
        ctx.moveTo(Math.cos(angle) * inner, Math.sin(angle) * inner);
        ctx.lineTo(Math.cos(angle) * outer, Math.sin(angle) * outer);
        ctx.stroke();
      }

      // Two tiny orbiting fireflies.
      ctx.fillStyle = themeColorFor(theme, "accent", 0.9 * fade);
      ctx.shadowColor = themeColorFor(theme, "accent", 0.8);
      ctx.shadowBlur = 8;
      for (const direction of [-1, 1]) {
        const angle = direction * (progress * 4.7) + 0.4;
        ctx.beginPath();
        ctx.arc(
          Math.cos(angle) * radius * 0.8,
          Math.sin(angle) * radius * 0.8,
          1.6,
          0,
          TAU,
        );
        ctx.fill();
      }
      ctx.shadowBlur = 0;

      // A four-point spark at the very centre, fading faster than the ring.
      const sparkFade = Math.pow(1 - Math.min(1, progress * 2.2), 2);
      if (sparkFade > 0.01) {
        ctx.fillStyle = themeColorFor(theme, "main", 0.95 * sparkFade);
        const spark = 3.4 + 3.8 * eased;
        ctx.beginPath();
        ctx.moveTo(0, -spark);
        ctx.quadraticCurveTo(0.8, -0.8, spark, 0);
        ctx.quadraticCurveTo(0.8, 0.8, 0, spark);
        ctx.quadraticCurveTo(-0.8, 0.8, -spark, 0);
        ctx.quadraticCurveTo(-0.8, -0.8, 0, -spark);
        ctx.fill();
      }
      ctx.restore();
    }
    state.ripples = state.ripples.filter((ripple) => now - ripple.start < ripple.duration);
  }

  function tick(now) {
    if (!state.enabled) {
      state.raf = 0;
      return;
    }
    const delta = Math.min(42, Math.max(1, now - (state.lastFrame || now - 16)));
    state.lastFrame = now;
    const idleGoal = state.visible && now - state.lastMove < 500 ? 1 : 0;
    state.idleAlpha += (idleGoal - state.idleAlpha) * (1 - Math.exp(-delta / 70));

    const ease = 1 - Math.exp(-delta / 34);
    const oldX = state.x;
    const oldY = state.y;
    state.x += (state.targetX - state.x) * ease;
    state.y += (state.targetY - state.y) * ease;
    const instantSpeed = Math.hypot(state.x - oldX, state.y - oldY) / Math.max(1, delta / 16.7);
    state.speed += (instantSpeed - state.speed) * 0.2;
    const themeGoal = themeAt(state.x, state.y);
    state.themeMix += (themeGoal - state.themeMix) * (1 - Math.exp(-delta / 100));

    if (state.visible) {
      const last = state.points[state.points.length - 1];
      const movement = last
        ? Math.hypot(state.x - last.x, state.y - last.y)
        : Math.hypot(state.x - state.lastX, state.y - state.lastY);
      if ((!last && now - state.lastMove < 110) || (last && movement > 0.9)) {
        state.points.push({ x: state.x, y: state.y, t: now });
      }
      if (state.points.length > MAX_TRAIL_POINTS) {
        state.points.splice(0, state.points.length - MAX_TRAIL_POINTS);
      }
    }
    state.points = state.points.filter((point) => now - point.t < TRAIL_LIFETIME);

    ctx.clearRect(0, 0, state.width, state.height);
    drawTrail(now);
    drawRipples(now);
    drawHead(now);

    const converging = Math.hypot(state.targetX - state.x, state.targetY - state.y) > 0.12;
    const keepRunning =
      state.ripples.length > 0 ||
      (state.visible && (state.idleAlpha > 0.012 || now - state.lastMove < 820 || converging));
    if (keepRunning) {
      state.raf = requestAnimationFrame(tick);
    } else {
      state.raf = 0;
      ctx.clearRect(0, 0, state.width, state.height);
      state.lastFrame = 0;
    }
  }

  function ensureRaf() {
    if (!state.enabled || state.raf) return;
    state.lastFrame = 0;
    state.raf = requestAnimationFrame(tick);
  }

  function syncEnabled() {
    const shouldEnable = finePointer.matches && !reduceMotion.matches;
    if (shouldEnable === state.enabled) return;
    state.enabled = shouldEnable;
    document.body.classList.toggle("has-ambient-cursor", shouldEnable);
    if (shouldEnable) {
      sizeCanvas();
      state.lastFrame = 0;
      if (canvas.hasAttribute("popover") && typeof canvas.showPopover === "function") {
        try {
          if (!canvas.matches(":popover-open")) canvas.showPopover();
        } catch {
          /* Popover top-layer support is optional; the fixed canvas still works. */
        }
      }
      ensureRaf();
    } else {
      if (canvas.matches(":popover-open")) {
        try {
          canvas.hidePopover();
        } catch {
          /* already closed */
        }
      }
      cancelAnimationFrame(state.raf);
      state.raf = 0;
      state.visible = false;
      state.points = [];
      state.ripples = [];
      state.idleAlpha = 0;
      ctx.clearRect(0, 0, state.width, state.height);
    }
  }

  function onPointerMove(event) {
    if (!state.enabled || event.pointerType !== "mouse") return;
    const now = performance.now();
    if (!state.visible) {
      state.visible = true;
      state.x = event.clientX;
      state.y = event.clientY;
      state.lastX = event.clientX;
      state.lastY = event.clientY;
      state.points = [{ x: event.clientX, y: event.clientY, t: now }];
    }
    state.targetX = event.clientX;
    state.targetY = event.clientY;
    state.lastMove = now;
    ensureRaf();
  }

  function onPointerDown(event) {
    if (!state.enabled || event.pointerType !== "mouse" || event.button !== 0) return;
    state.ripples.push({
      x: event.clientX,
      y: event.clientY,
      start: performance.now(),
      duration: 960,
      theme: themeAt(event.clientX, event.clientY),
    });
    if (state.ripples.length > 8) state.ripples.shift();
    // Make sure the reticle springs back to the exact pointer position for a
    // crisp answer to the click, then resumes its soft trailing motion.
    state.targetX = event.clientX;
    state.targetY = event.clientY;
    state.lastMove = performance.now();
    ensureRaf();
  }

  function hideCursor() {
    state.visible = false;
    state.points = [];
  }

  function raiseAmbientLayer() {
    if (
      !state.enabled ||
      !canvas.hasAttribute("popover") ||
      typeof canvas.showPopover !== "function"
    ) {
      return;
    }
    try {
      if (canvas.matches(":popover-open")) canvas.hidePopover();
      canvas.showPopover();
    } catch {
      /* ignore top-layer reordering failures */
    }
  }

  document.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  window.addEventListener("youkong:ambient-raise", raiseAmbientLayer);
  document.documentElement.addEventListener("mouseleave", hideCursor);
  window.addEventListener("blur", hideCursor);
  window.addEventListener("scroll", () => {
    state.points = [];
  }, { passive: true });
  window.addEventListener("resize", () => {
    sizeCanvas();
    state.points = [];
  }, { passive: true });
  finePointer.addEventListener?.("change", syncEnabled);
  reduceMotion.addEventListener?.("change", syncEnabled);

  syncEnabled();
}
