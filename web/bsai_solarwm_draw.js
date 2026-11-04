/**
 * BSAI SolarWM-H3 Draw-to-Trajectory (画线轨迹).
 *
 * Adds a "画线轨迹 Draw→Trajectory" DOM widget to the
 * "BSAI_SolarWM_H3_Generate" (一键生成) node: draw a line on the
 * mini canvas and it is converted back into the node's camera
 * trajectory FLOAT widgets.
 *
 * Three drawing modes, each mapping to a subset of the 9 camera params:
 *
 *   1. 环绕 Orbit  (top view, polar grid)  ->
 *        start_angle (start point angle)
 *        orbit_turns (total angle swept around center, ±1 turn)
 *        radius      (start distance to center)
 *        radius_end  (end distance to center)
 *   2. 升降 Height (side view, height ruler) ->
 *        height     (start height)
 *        height_end (end height)
 *        tilt_speed (vertical look angle change, rad)
 *   3. 摇摄 Pan    (timeline, ±1 turn ruler) ->
 *        pan_speed  (total horizontal pan, right edge offset)
 *
 * look_at_y is left to the existing slider. All conversions clamp and
 * snap to each widget's min/max/step. Values are written through
 * widget.callback so the centered-slider extension repaints live.
 *
 * Strategy mirrors bsai_solarwm_sliders.js: pure frontend extension,
 * registered via app.registerExtension, no backend changes.
 */
console.log("[BSAI-SolarWM-Draw] extension script loaded");

import { app } from "../../../scripts/app.js";

const TARGET_NODE = "BSAI_SolarWM_H3_Generate";

const ORBIT_R_MAX = 15.0;   // world units at canvas edge
const HEIGHT_RANGE = 10.0;  // ±world units for height mode
const TILT_REF_RADIUS = 3.0; // radius assumed when converting Δheight → tilt rad

// ---------------------------------------------------------------------------
// Math helpers
// ---------------------------------------------------------------------------

function clamp(v, lo, hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

function roundToStep(v, step, min) {
    if (!step || step <= 0) return v;
    const k = Math.round((v - min) / step);
    return min + k * step;
}

function unwrapAngles(angles) {
    // Convert a series of -π..π angles into a continuous (unwrapped) series.
    const out = angles.slice();
    for (let i = 1; i < out.length; i++) {
        let d = out[i] - out[i - 1];
        while (d > Math.PI) { out[i] -= 2 * Math.PI; d -= 2 * Math.PI; }
        while (d < -Math.PI) { out[i] += 2 * Math.PI; d += 2 * Math.PI; }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Widget writers
// ---------------------------------------------------------------------------

function setWidgetValue(node, name, value) {
    const w = (node.widgets || []).find((x) => x.name === name);
    if (!w) return false;
    const min = w.options?.min ?? -Infinity;
    const max = w.options?.max ?? Infinity;
    const step = w.options?.step;
    let v = clamp(value, min, max);
    if (step && step > 0) v = roundToStep(v, step, min);
    if (v === w.value) return true;
    w.value = v;
    try { w.callback?.(v); } catch (_) {}
    // Keep the inline <input> in sync, same as the slider extension.
    const el = w.element;
    if (el) {
        const input = el.querySelector("input,textarea");
        if (input) {
            input.value = v;
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));
        }
    }
    return true;
}

// ---------------------------------------------------------------------------
// Canvas drawing
// ---------------------------------------------------------------------------

function setupCanvas(canvas, W, H) {
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.round(W * dpr), bh = Math.round(H * dpr);
    // Only touch the drawing buffer, never canvas.style — changing the CSS
    // box size would re-trigger the ResizeObserver and cause an infinite
    // render loop ("jumping" panel).
    if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    return ctx;
}

function drawBackground(ctx, W, H, bg) {
    if (!bg || !bg.img) return;
    const img = bg.img;
    const iw = img.naturalWidth || img.width || W;
    const ih = img.naturalHeight || img.height || H;
    if (!iw || !ih) return;
    const scale = Math.max(W / iw, H / ih);
    const dw = iw * scale, dh = ih * scale;
    ctx.globalAlpha = 0.85;
    ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    ctx.globalAlpha = 1;
}

function drawGrid(ctx, W, H, mode) {
    const cx = W / 2, cy = H / 2;
    ctx.lineWidth = 1;

    if (mode === "orbit") {
        // Polar grid: concentric rings + 12 rays + center cross.
        const rings = [0.25, 0.5, 0.75, 1.0];
        for (const r of rings) {
            ctx.beginPath();
            ctx.strokeStyle = "rgba(255,255,255,0.14)";
            ctx.arc(cx, cy, Math.min(W, H) / 2 * r, 0, Math.PI * 2);
            ctx.stroke();
        }
        for (let i = 0; i < 12; i++) {
            const a = (i / 12) * Math.PI * 2;
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(cx + Math.cos(a) * Math.min(W, H) / 2,
                       cy + Math.sin(a) * Math.min(W, H) / 2);
            ctx.strokeStyle = "rgba(255,255,255,0.08)";
            ctx.stroke();
        }
        // Center target
        ctx.beginPath();
        ctx.moveTo(cx - 8, cy); ctx.lineTo(cx + 8, cy);
        ctx.moveTo(cx, cy - 8); ctx.lineTo(cx, cy + 8);
        ctx.strokeStyle = "rgba(255,220,120,0.9)";
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.lineWidth = 1;
        ctx.fillStyle = "rgba(255,220,120,0.95)";
        ctx.font = "10px sans-serif";
        ctx.fillText("目标", cx + 12, cy + 14);
    } else if (mode === "height") {
        // Side view: horizontal height rulers every 2 units, 0 midline.
        const rows = 11; // -10..10
        for (let i = 0; i < rows; i++) {
            const y = (i / (rows - 1)) * H;
            const val = HEIGHT_RANGE - (i / (rows - 1)) * 2 * HEIGHT_RANGE;
            ctx.beginPath();
            ctx.moveTo(0, y); ctx.lineTo(W, y);
            ctx.strokeStyle = (Math.abs(val) < 0.01)
                ? "rgba(120,220,120,0.55)"
                : "rgba(255,255,255,0.12)";
            ctx.stroke();
            ctx.fillStyle = "rgba(255,255,255,0.45)";
            ctx.font = "9px sans-serif";
            ctx.fillText(String(Math.round(val)), 4, y - 2);
        }
        ctx.fillStyle = "rgba(255,255,255,0.35)";
        ctx.font = "10px sans-serif";
        ctx.fillText("开始", 6, H - 4);
        ctx.textAlign = "right";
        ctx.fillText("结束", W - 6, H - 4);
        ctx.textAlign = "left";
    } else {
        // Pan: timeline, ±1 turn rulers.
        for (let i = 0; i < 9; i++) {
            const y = (i / 8) * H;
            const val = 1 - (i / 8) * 2;
            ctx.beginPath();
            ctx.moveTo(0, y); ctx.lineTo(W, y);
            ctx.strokeStyle = (Math.abs(val) < 0.01)
                ? "rgba(120,220,120,0.55)"
                : "rgba(255,255,255,0.12)";
            ctx.stroke();
            ctx.fillStyle = "rgba(255,255,255,0.45)";
            ctx.font = "9px sans-serif";
            ctx.fillText(val.toFixed(1), 4, y - 2);
        }
        ctx.fillStyle = "rgba(255,255,255,0.35)";
        ctx.font = "10px sans-serif";
        ctx.fillText("左摇← 时间 →右摇", 6, H - 4);
    }
}

function drawPath(ctx, W, H, pts, mode) {
    if (!pts || pts.length < 2) return;
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#4fc3f7";
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.stroke();

    // Direction arrow at the tail
    const a = pts[pts.length - 2], b = pts[pts.length - 1];
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    ctx.fillStyle = "#4fc3f7";
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - 8 * Math.cos(ang - 0.45), b.y - 8 * Math.sin(ang - 0.45));
    ctx.lineTo(b.x - 8 * Math.cos(ang + 0.45), b.y - 8 * Math.sin(ang + 0.45));
    ctx.closePath();
    ctx.fill();

    // Start / end markers
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = "#8ce99a";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(b.x, b.y, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = "#ff8787";
    ctx.fill();
}

// ---------------------------------------------------------------------------
// Conversions
// ---------------------------------------------------------------------------

function convertOrbit(pts, W, H) {
    if (!pts || pts.length < 2) return null;
    const cx = W / 2, cy = H / 2;
    const R = Math.min(W, H) / 2;
    const angles = [];
    const dists = [];
    for (const p of pts) {
        const nx = (p.x - cx) / R;
        const ny = (p.y - cy) / R;
        angles.push(Math.atan2(ny, nx));
        dists.push(Math.sqrt(nx * nx + ny * ny));
    }
    const unw = unwrapAngles(angles);
    const theta0 = unw[0];
    const dTheta = unw[unw.length - 1] - theta0;
    const turns = dTheta / (2 * Math.PI);
    let startAngle = ((theta0 / (2 * Math.PI)) % 1 + 1) % 1; // 0..1
    let orbitTurns = clamp(turns, -1, 1);
    // Small starting-angle jitter: snap near-integer values to 0/0.25 etc.
    const d = (d, tol) => Math.abs(d) < tol;
    if (d(Math.round(startAngle * 4) - startAngle * 4, 0.01)) {
        startAngle = Math.round(startAngle * 4) / 4;
    }
    const toRadius = (dist) => clamp(0.1 + (dist / 1.4142) * (ORBIT_R_MAX - 0.1), 0.1, ORBIT_R_MAX);
    return {
        start_angle: startAngle,
        orbit_turns: orbitTurns,
        radius: toRadius(dists[0]),
        radius_end: toRadius(dists[dists.length - 1]),
        summary: `${orbitTurns >= 0 ? "+" : ""}${orbitTurns.toFixed(2)}圈 · r ${toRadius(dists[0]).toFixed(1)}→${toRadius(dists[dists.length - 1]).toFixed(1)}`,
    };
}

function convertHeight(pts, W, H) {
    if (!pts || pts.length < 2) return null;
    const toH = (y) => clamp((0.5 - y / H) * 2 * HEIGHT_RANGE, -HEIGHT_RANGE, HEIGHT_RANGE);
    const h0 = toH(pts[0].y);
    const h1 = toH(pts[pts.length - 1].y);
    // 俯仰用 atan 限制 ±60°，避免高度差大时 tilt 变 180° 水平转向（看起来像环绕）
    const tilt = clamp(Math.atan2(h1 - h0, TILT_REF_RADIUS), -Math.PI / 3, Math.PI / 3);
    // 升降是平移类运动，H3 视觉响应弱；自动叠加 0.2 圈小幅环绕（旋转带动画面），
    // 方向跟随画线走向（右→顺时针 +，左→逆时针 -，竖线默认顺时针 +），无需手动调。
    const dx = pts[pts.length - 1].x - pts[0].x;
    const orbit = Math.abs(dx) < 12 ? 0.2 : dx > 0 ? 0.2 : -0.2;
    return {
        height: h0,
        height_end: h1,
        tilt_speed: tilt,
        orbit_turns: orbit,
        summary: `高 ${h0 >= 0 ? "+" : ""}${h0.toFixed(1)}→${h1 >= 0 ? "+" : ""}${h1.toFixed(1)} · tilt ${tilt >= 0 ? "+" : ""}${tilt.toFixed(2)}rad | 环绕 ${orbit > 0 ? "+" : ""}${orbit.toFixed(2)}圈`,
    };
}

function convertPan(pts, W) {
    if (!pts || pts.length < 2) return null;
    const last = pts[pts.length - 1];
    // 摇摄：画满宽度 = ±90°（±0.25 圈），避免一画就 360° 转圈
    const pan = clamp((last.x / W - 0.5) * 0.5, -0.25, 0.25);
    return {
        pan_speed: pan,
        summary: `pan ${pan >= 0 ? "+" : ""}${pan.toFixed(2)}圈`,
    };
}

// ---------------------------------------------------------------------------
// DOM widget
// ---------------------------------------------------------------------------

function createDrawRoot(node) {
    const state = {
        mode: "orbit",
        lines: {},
        undo: {},
        bg: null,        // { img, source: "comfy"|"local", nodeId, label }
        bgManual: false, // true = 本地自定义背景（不跟随 LoadImage）
    };
    let bgPoll = null;   // interval id for LoadImage sync

    const root = document.createElement("div");
    root.className = "bsai-solarwm-draw";
    Object.assign(root.style, {
        width: "100%",
        boxSizing: "border-box",
        padding: "6px 8px",
        background: "rgba(0,0,0,0.25)",
        borderRadius: "6px",
        userSelect: "none",
        fontFamily: "inherit",
        fontSize: "12px",
        color: "#cfd8dc",
    });

    // ---- header: mode tabs ----
    const head = document.createElement("div");
    Object.assign(head.style, {
        display: "flex",
        gap: "4px",
        marginBottom: "4px",
        alignItems: "center",
    });
    const title = document.createElement("span");
    title.textContent = "画线轨迹";
    Object.assign(title.style, { color: "#90a4ae", marginRight: "4px", fontSize: "11px" });
    head.appendChild(title);

    const modes = [
        { id: "orbit", label: "环绕" },
        { id: "height", label: "升降" },
        { id: "pan", label: "摇摄" },
    ];
    const modeBtns = {};
    for (const m of modes) {
        const b = document.createElement("button");
        b.textContent = m.label;
        Object.assign(b.style, {
            flex: "0 0 auto",
            padding: "1px 8px",
            fontSize: "11px",
            lineHeight: "16px",
            border: "1px solid #455a64",
            borderRadius: "3px",
            background: "#263238",
            color: "#b0bec5",
            cursor: "pointer",
        });
        b.addEventListener("click", (e) => {
            e.stopPropagation();
            state.mode = m.id;
            refreshTabs();
            render();
        });
        head.appendChild(b);
        modeBtns[m.id] = b;
    }
    function refreshTabs() {
        for (const m of modes) {
            const active = state.mode === m.id;
            modeBtns[m.id].style.background = active ? "#1565c0" : "#263238";
            modeBtns[m.id].style.color = active ? "#ffffff" : "#b0bec5";
            modeBtns[m.id].style.borderColor = active ? "#42a5f5" : "#455a64";
        }
    }
    root.appendChild(head);

    // ---- background tool row ----
    const bgRow = document.createElement("div");
    Object.assign(bgRow.style, {
        display: "flex",
        gap: "4px",
        marginBottom: "4px",
        alignItems: "center",
        fontSize: "11px",
    });
    const bgLabel = document.createElement("span");
    Object.assign(bgLabel.style, {
        flex: "1 1 auto",
        color: "#90a4ae",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
    });
    bgLabel.textContent = "背景: 无";
    bgRow.appendChild(bgLabel);
    function bgBtn(label, fn) {
        const b = document.createElement("button");
        b.textContent = label;
        Object.assign(b.style, {
            flex: "0 0 auto",
            padding: "0 6px",
            fontSize: "11px",
            lineHeight: "15px",
            border: "1px solid #455a64",
            borderRadius: "3px",
            background: "#263238",
            color: "#b0bec5",
            cursor: "pointer",
        });
        b.addEventListener("click", (e) => {
            e.stopPropagation();
            fn();
        });
        return b;
    }
    const changeBgBtn = bgBtn("更换图片", () => fileInput.click());
    const clearBgBtn = bgBtn("清除", () => {
        state.bg = null;
        state.bgManual = false;
        updateBgLabel();
        render();
    });
    bgRow.appendChild(changeBgBtn);
    bgRow.appendChild(clearBgBtn);
    root.appendChild(bgRow);

    // Hidden local-file picker for custom backgrounds (图2 / 图N).
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "image/*";
    fileInput.style.display = "none";
    fileInput.addEventListener("change", () => {
        const f = fileInput.files && fileInput.files[0];
        fileInput.value = "";
        if (!f) return;
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                state.bg = { img, source: "local", nodeId: null, label: f.name };
                state.bgManual = true;
                updateBgLabel();
                render();
            };
            img.src = reader.result;
        };
        reader.readAsDataURL(f);
    });
    root.appendChild(fileInput);

    function updateBgLabel() {
        if (!state.bg) { bgLabel.textContent = "背景: 无"; return; }
        bgLabel.textContent = state.bg.source === "local"
            ? "背景: 本地(" + state.bg.label + ")"
            : "背景: 自动(图1: " + state.bg.label + ")";
    }

    // ---- LoadImage auto-sync (图1) ----
    function scanLoadImages() {
        const g = app.graph;
        if (!g || !g._nodes) return [];
        return g._nodes.filter(
            (n) => n.comfyClass === "LoadImage" || n.type === "LoadImage",
        );
    }
    function getNodeImage(n) {
        const imgs = n?.imgs;
        if (imgs && imgs.length && imgs[0]) return imgs[0];
        return null;
    }
    function getNodeLabel(n) {
        if (n?.title) return n.title;
        const w = (n?.widgets || []).find((x) => x.name === "image");
        return (w && w.value) || ("LoadImage " + n.id);
    }
    function refreshBackground() {
        if (state.bgManual) return; // 本地自定义背景优先
        const nodes = scanLoadImages();
        if (!nodes.length) {
            if (state.bg) { state.bg = null; updateBgLabel(); render(); }
            return;
        }
        // 图1 = 工作流中第一个已加载图片的 LoadImage（或保持当前跟随的节点）
        let target = null;
        if (state.bg && state.bg.source === "comfy") {
            target = nodes.find((n) => n.id === state.bg.nodeId) || null;
        }
        if (!target) {
            target = nodes.find((n) => getNodeImage(n)) || nodes[0];
        }
        const img = getNodeImage(target);
        if (!img) return; // 图片还没加载完，等下一轮
        if (!state.bg || state.bg.img !== img || state.bg.nodeId !== target.id) {
            state.bg = { img, source: "comfy", nodeId: target.id, label: getNodeLabel(target) };
            updateBgLabel();
            render();
        }
    }
    refreshBackground();
    bgPoll = setInterval(refreshBackground, 2000);
    root.__bsaiBgPoll = bgPoll;
    // 即时触发：LoadImage 图片变化事件
    root.__bsaiBgHandler = refreshBackground;
    window.addEventListener("bsai-solarwm-bg-changed", root.__bsaiBgHandler);

    // ---- canvas ----
    const CW = 260, CH = 150;
    const canvas = document.createElement("canvas");
    Object.assign(canvas.style, {
        display: "block",
        width: "100%",
        height: CH + "px",
        borderRadius: "4px",
        background: "rgba(0,0,0,0.5)",
        cursor: "crosshair",
        touchAction: "none",
    });
    root.appendChild(canvas);

    // ---- status line ----
    const status = document.createElement("div");
    Object.assign(status.style, {
        marginTop: "4px",
        minHeight: "14px",
        fontSize: "11px",
        color: "#80cbc4",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
    });
    status.textContent = "在画布上拖动画线，点[应用]写入相机参数";
    root.appendChild(status);

    // ---- buttons ----
    const btns = document.createElement("div");
    Object.assign(btns.style, { display: "flex", gap: "4px", marginTop: "4px" });
    function makeBtn(label, fn, primary) {
        const b = document.createElement("button");
        b.textContent = label;
        Object.assign(b.style, {
            flex: "1 1 0",
            padding: "2px 0",
            fontSize: "11px",
            lineHeight: "16px",
            border: "1px solid #455a64",
            borderRadius: "3px",
            background: primary ? "#1b5e20" : "#263238",
            color: primary ? "#c8e6c9" : "#b0bec5",
            cursor: "pointer",
        });
        b.addEventListener("click", (e) => {
            e.stopPropagation();
            fn();
        });
        return b;
    }
    const applyBtn = makeBtn("应用 Apply", () => applyDraw(), true);
    const clearBtn = makeBtn("清除", () => clearDraw());
    const undoBtn = makeBtn("撤销", () => undoDraw());
    btns.appendChild(applyBtn);
    btns.appendChild(clearBtn);
    btns.appendChild(undoBtn);
    root.appendChild(btns);

    // ---- canvas interaction ----
    let drawing = false;
    let pts = [];

    function localPos(e) {
        const r = canvas.getBoundingClientRect();
        return {
            x: clamp((e.clientX - r.left) / r.width, 0, 1) * (r.width || 1),
            y: clamp((e.clientY - r.top) / r.height, 0, 1) * (r.height || 1),
        };
    }

    function render() {
        const r = canvas.getBoundingClientRect();
        const W = r.width || CW;
        const H = r.height || CH;
        const ctx = setupCanvas(canvas, W, H);
        drawBackground(ctx, W, H, state.bg);
        drawGrid(ctx, W, H, state.mode);
        const line = state.lines[state.mode] || [];
        drawPath(ctx, W, H, line, state.mode);
        const conv = convert(line, W, H);
        if (conv) status.textContent = "预览: " + conv.summary;
        else status.textContent = "在画布上拖动画线，点[应用]写入相机参数";
    }

    function convert(ptsArr, W, H) {
        if (state.mode === "orbit") return convertOrbit(ptsArr, W, H);
        if (state.mode === "height") return convertHeight(ptsArr, W, H);
        return convertPan(ptsArr, W);
    }

    canvas.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        drawing = true;
        pts = [];
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
        const p = localPos(e);
        pts.push(p);
        state.lines[state.mode] = pts;
        render();
    });
    canvas.addEventListener("pointermove", (e) => {
        if (!drawing) return;
        e.preventDefault();
        e.stopPropagation();
        const p = localPos(e);
        const last = pts[pts.length - 1];
        if (last && Math.hypot(p.x - last.x, p.y - last.y) < 1.5) return;
        pts.push(p);
        state.lines[state.mode] = pts;
        render();
    });
    const endDraw = (e) => {
        if (!drawing) return;
        drawing = false;
        try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
        e.preventDefault();
        e.stopPropagation();
        if (pts.length < 2) state.lines[state.mode] = [];
        render();
        // 画完自动应用（含模式互斥清零），无需再手动点[应用]
        if (state.lines[state.mode] && state.lines[state.mode].length >= 2) {
            applyDraw();
        }
    };
    canvas.addEventListener("pointerup", endDraw);
    canvas.addEventListener("pointercancel", endDraw);

    function currentLine() { return state.lines[state.mode] || []; }

    // 模式互斥：应用某个模式时，把其他模式的参数清零，防止残留（如
    // orbit_turns 残留导致升降/摇摄"总是环绕"）。
    const MODE_CLEAR = {
        orbit: ["pan_speed", "tilt_speed", "height", "height_end"],
        height: ["orbit_turns", "start_angle", "pan_speed"],
        pan: ["orbit_turns", "start_angle", "height", "height_end", "tilt_speed"],
    };

    function applyDraw() {
        const r = canvas.getBoundingClientRect();
        const W = r.width || CW, H = r.height || CH;
        const line = currentLine();
        if (line.length < 2) {
            status.textContent = "请先画一条线";
            return;
        }
        // 先清零其他模式的参数，再写本模式换算值
        const clear = MODE_CLEAR[state.mode] || [];
        for (const k of clear) setWidgetValue(node, k, 0);
        const conv = convert(line, W, H);
        if (!conv) return;
        const updated = [];
        for (const [k, v] of Object.entries(conv)) {
            if (k === "summary") continue;
            if (setWidgetValue(node, k, v)) updated.push(k);
        }
        // 读取 9 个参数最终实际值，状态栏显示（诊断：是否清零成功）
        const final = {};
        const names = ["orbit_turns", "start_angle", "radius", "radius_end", "height", "height_end", "pan_speed", "tilt_speed", "look_at_y"];
        for (const n of names) {
            const w = (node.widgets || []).find((x) => x.name === n);
            final[n] = w ? w.value : null;
        }
        status.textContent = `已应用: ${conv.summary} | orbit=${final.orbit_turns} h=${final.height}→${final.height_end} pan=${final.pan_speed}`;
        console.log("[BSAI-SolarWM-Draw] applied", updated, conv, "final", final);
    }

    function clearDraw() {
        state.undo[state.mode] = state.lines[state.mode] || [];
        state.lines[state.mode] = [];
        render();
    }

    function undoDraw() {
        const prev = state.undo[state.mode];
        if (prev && prev.length) {
            state.lines[state.mode] = prev.slice();
            state.undo[state.mode] = [];
            render();
        }
    }

    // Repaint when the node size changes (resize).
    const ro = new ResizeObserver(() => render());
    ro.observe(canvas);
    root.__bsaiDrawRO = ro; // for cleanup on node removal

    refreshTabs();
    render();

    return root;
}

// ---------------------------------------------------------------------------
// Node setup
// ---------------------------------------------------------------------------

function setupNode(node) {
    if (node.__bsaiDrawSetup) return;
    node.__bsaiDrawSetup = true;

    if (typeof node.addDOMWidget !== "function") {
        console.log("[BSAI-SolarWM-Draw] addDOMWidget unavailable; extension disabled");
        return;
    }

    let widget = null;
    const root = createDrawRoot(node);
    try {
        widget = node.addDOMWidget(
            "bsai_solarwm_draw",
            "画线轨迹 Draw→Trajectory",
            root,
        );
    } catch (e) {
        console.log("[BSAI-SolarWM-Draw] addDOMWidget failed", e);
        return;
    }
    const WIDGET_H = 260;
    widget.computedHeight = WIDGET_H;
    widget.computeSize = function (width) {
        return [width, WIDGET_H];
    };
    widget.serializeValue = false;
    widget.serialize = false;
    if (widget.options) widget.options.serialize = false;
    node.__bsaiDrawWidget = widget;

    // Cleanup on removal
    const origOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        try {
            this.__bsaiDrawWidget?.element?.__bsaiDrawRO?.disconnect();
            if (this.__bsaiDrawWidget?.element?.__bsaiBgPoll) {
                clearInterval(this.__bsaiDrawWidget.element.__bsaiBgPoll);
            }
            if (this.__bsaiDrawWidget?.element?.__bsaiBgHandler) {
                window.removeEventListener("bsai-solarwm-bg-changed", this.__bsaiDrawWidget.element.__bsaiBgHandler);
            }
        } catch (_) {}
        return origOnRemoved?.apply(this, arguments);
    };
}

// ---------------------------------------------------------------------------
// Extension registration
// ---------------------------------------------------------------------------

app.registerExtension({
    name: "BSAI.SolarWM_H3.DrawTrajectory",

    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        if (nodeData?.name !== TARGET_NODE) return;
        const wrap = (key) => {
            const orig = nodeType.prototype[key];
            nodeType.prototype[key] = function () {
                const r = orig?.apply(this, arguments);
                setupNode(this);
                return r;
            };
        };
        wrap("onNodeCreated");
        wrap("onConfigure");
    },

    async loadedGraphNode(node) {
        if (node?.comfyClass !== TARGET_NODE) return;
        setupNode(node);
    },
});

// ---------------------------------------------------------------------------
// Background sync: notify draw panels when a LoadImage node's image changes.
// ---------------------------------------------------------------------------
app.registerExtension({
    name: "BSAI.SolarWM_H3.DrawBackgroundSync",

    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        if (nodeData?.name !== "LoadImage") return;
        const orig = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = orig?.apply(this, arguments);
            const w = (this.widgets || []).find((x) => x.name === "image");
            if (w) {
                const oc = w.callback;
                w.callback = function () {
                    const r2 = oc?.apply(this, arguments);
                    window.dispatchEvent(new CustomEvent("bsai-solarwm-bg-changed"));
                    return r2;
                };
            }
            // 图片加载完成后 ComfyUI 会设置 imgs；立即广播一次让面板刷新
            window.dispatchEvent(new CustomEvent("bsai-solarwm-bg-changed"));
            return r;
        };
    },
});
