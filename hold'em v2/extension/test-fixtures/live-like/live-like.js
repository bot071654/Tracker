/*
 * LOCAL TEST FIXTURE - NOT A REAL GAME. No money, no network, no gameplay.
 *
 * A model of how a live-dealer card table is typically rendered, built only
 * to gather evidence about how the extension's capture -> region detection
 * -> recognition pipeline behaves on that style of rendering. It is a MODEL:
 * what it shows is how the pipeline copes with these characteristics, not
 * that it works on any real site.
 *
 * Characteristics modelled (taken from the screenshots of a live table the
 * project was shown earlier):
 *   - a 16:9 stage letterboxed inside a black page; scale follows the
 *     viewport, independent of devicePixelRatio
 *   - a video-style background (curtain, felt, dealer with a bright shirt,
 *     grain) and a separate card/overlay layer - "mixed" rendering - or a
 *     single canvas ("canvas" mode)
 *   - pip-symbol card faces: rank above the pip (stacked, not side by side),
 *     a rotated copy of the index bottom-right, a mid-card "barcode"
 *   - tightly spaced, slightly arced/tilted board cards that touch/overlap
 *   - face-down card backs for the dealer until the reveal
 *   - bright non-card shapes that could trip a white-face detector (shirt,
 *     big text) and small card-like icons (summary strips) as distractors
 *
 * Everything is exposed through window.liveLike so a test can set a state,
 * and export pixel-exact frames + ground truth for ANY viewport/DPR.
 */
(() => {
  "use strict";

  const STAGE_W = 1280;
  const STAGE_H = 720;
  const CARD_W = 62;
  const CARD_H = 86;
  const params = new URLSearchParams(location.search);
  const MODE = params.get("mode") === "canvas" ? "canvas" : "mixed";

  const HANDS = {
    dealerWins: { player: ["8S", "9C"], board: ["2D", "QH", "3D", "3H", "6S"], dealer: ["8D", "QD"] },
    playerWins: { player: ["AS", "AH"], board: ["2D", "5H", "9C", "KD", "3S"], dealer: ["7C", "8C"] },
    tie: { player: ["AS", "AH"], board: ["2D", "3D", "4D", "5D", "6D"], dealer: ["KS", "KH"] },
    freshRelease: { player: ["10H", "10D"], board: ["3C", "6S", "9D", "JH", "4C"], dealer: ["8H", "8S"] },
    phase14History: { player: ["JC", "JD"], board: ["2C", "5C", "7S", "6H", "QS"], dealer: ["4S", "4H"] },
    phase15Persistence: { player: ["9S", "9H"], board: ["5S", "6C", "10S", "JS", "QC"], dealer: ["7D", "7H"] },
  };
  const STAGES = ["empty", "player", "flop", "turn", "river", "complete"];
  const SLOT_ORDER = ["dealer_1", "dealer_2", "flop_1", "flop_2", "flop_3", "turn", "river", "player_1", "player_2"];

  // Optional board card pitch in stage px: ?spacing=74. Default 0 keeps the original 66px pitch.
  // Only pitch is affected; card art, size, hand and rendering mode are unchanged.
  const spacingParam = Number(params.get("spacing"));
  const SPACING = Number.isFinite(spacingParam) && spacingParam >= 58 && spacingParam <= 90 ? Math.round(spacingParam) : 0;
  const state = { hand: "dealerWins", stage: "complete", tilt: 1, overlap: 1, grain: 1, spacing: SPACING };

  // ---- deterministic randomness -------------------------------------------------
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---- card art ---------------------------------------------------------------
  function pipPath(suit) {
    const p = new Path2D();
    const circle = (cx, cy, r) => {
      p.moveTo(cx + r, cy);
      p.arc(cx, cy, r, 0, Math.PI * 2);
    };
    const poly = (pts) => {
      p.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) p.lineTo(pts[i][0], pts[i][1]);
      p.closePath();
    };
    if (suit === "H") {
      circle(0.28, 0.3, 0.27);
      circle(0.72, 0.3, 0.27);
      poly([[0.03, 0.4], [0.5, 0.98], [0.97, 0.4]]);
    } else if (suit === "D") {
      poly([[0.5, 0], [0.92, 0.5], [0.5, 1], [0.08, 0.5]]);
    } else if (suit === "C") {
      circle(0.5, 0.27, 0.25);
      circle(0.26, 0.6, 0.25);
      circle(0.74, 0.6, 0.25);
      poly([[0.42, 0.55], [0.58, 0.55], [0.72, 1], [0.28, 1]]);
    } else {
      circle(0.28, 0.64, 0.27);
      circle(0.72, 0.64, 0.27);
      poly([[0.03, 0.56], [0.5, 0], [0.97, 0.56]]);
      poly([[0.42, 0.7], [0.58, 0.7], [0.72, 1], [0.28, 1]]);
    }
    return p;
  }

  function drawPip(ctx, suit, x, y, size) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(size, size);
    ctx.fillStyle = suit === "H" || suit === "D" ? "#d10a0a" : "#101010";
    ctx.fill(pipPath(suit));
    ctx.restore();
  }

  function parseCard(card) {
    return { rank: card.slice(0, -1), suit: card.slice(-1) };
  }

  /** Draws one card with its top-left at (0,0) in the current transform; returns index rects in card space. */
  function drawFace(ctx, card, w, h, scale) {
    const { rank, suit } = parseCard(card);
    const r = 5 * scale;
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.45)";
    ctx.shadowBlur = 5 * scale;
    ctx.shadowOffsetY = 2 * scale;
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, "#ffffff");
    g.addColorStop(1, "#f0f0ee");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, r);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = "#a8a8a8";
    ctx.lineWidth = 1 * scale;
    ctx.beginPath();
    ctx.roundRect(0.5, 0.5, w - 1, h - 1, r);
    ctx.stroke();

    const color = suit === "H" || suit === "D" ? "#d10a0a" : "#101010";
    const fontPx = (rank.length === 2 ? 22 : 26) * scale;
    const index = (rotated) => {
      ctx.save();
      if (rotated) {
        ctx.translate(w, h);
        ctx.rotate(Math.PI);
      }
      ctx.fillStyle = color;
      ctx.font = `700 ${fontPx}px Arial, Helvetica, sans-serif`;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(rank, 5 * scale, 25 * scale);
      drawPip(ctx, suit, 7 * scale, 31 * scale, 17 * scale);
      ctx.restore();
    };
    index(false);
    index(true);
    // The mid-card "barcode" (three flat grey bars).
    ctx.fillStyle = "#8c8c8c";
    for (let i = 0; i < 3; i++) ctx.fillRect(w * 0.3, h * 0.46 + i * 5 * scale, w * 0.4, 2 * scale);

    return {
      rankRect: [5 * scale, 25 * scale - fontPx * 0.72, rank.length === 2 ? fontPx * 1.15 : fontPx * 0.62, fontPx * 0.72],
      suitRect: [7 * scale, 31 * scale, 17 * scale, 17 * scale],
    };
  }

  function drawBack(ctx, w, h, scale) {
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.45)";
    ctx.shadowBlur = 5 * scale;
    ctx.fillStyle = "#e9eef2";
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, 5 * scale);
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = "#c8506a";
    ctx.beginPath();
    ctx.roundRect(3 * scale, 3 * scale, w - 6 * scale, h - 6 * scale, 3 * scale);
    ctx.fill();
    ctx.strokeStyle = "#e7a0b0";
    ctx.lineWidth = 1 * scale;
    for (let x = -h; x < w; x += 7 * scale) {
      ctx.beginPath();
      ctx.moveTo(3 * scale + x, 3 * scale);
      ctx.lineTo(3 * scale + x + h, h - 3 * scale);
      ctx.stroke();
    }
  }

  /** Axis-aligned bounding box of a (w x h) rectangle rotated by `angle` about its centre at (cx, cy). */
  function rotatedBounds(cx, cy, w, h, angle) {
    const c = Math.abs(Math.cos(angle));
    const s = Math.abs(Math.sin(angle));
    const bw = w * c + h * s;
    const bh = w * s + h * c;
    return [cx - bw / 2, cy - bh / 2, bw, bh];
  }

  function placeCard(ctx, card, x, y, angle, faceDown, truth, slot) {
    const cx = x + CARD_W / 2;
    const cy = y + CARD_H / 2;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);
    ctx.translate(-CARD_W / 2, -CARD_H / 2);
    let idx = null;
    if (faceDown) drawBack(ctx, CARD_W, CARD_H, 1);
    else idx = drawFace(ctx, card, CARD_W, CARD_H, 1);
    ctx.restore();
    if (!faceDown && slot) {
      const toStage = (rect) => {
        // un-rotated index rects, mapped through the card's rotation about its centre
        const [rx, ry, rw, rh] = rect;
        const corners = [[rx, ry], [rx + rw, ry], [rx, ry + rh], [rx + rw, ry + rh]].map(([px, py]) => {
          const dx = px - CARD_W / 2;
          const dy = py - CARD_H / 2;
          return [cx + dx * Math.cos(angle) - dy * Math.sin(angle), cy + dx * Math.sin(angle) + dy * Math.cos(angle)];
        });
        const xs = corners.map((c) => c[0]);
        const ys = corners.map((c) => c[1]);
        return [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
      };
      truth.cards[slot] = {
        card,
        rect: rotatedBounds(cx, cy, CARD_W, CARD_H, angle),
        rankRect: toStage(idx.rankRect),
        suitRect: toStage(idx.suitRect),
      };
    }
  }

  // ---- background (the "video") -----------------------------------------------------
  function drawBackground(ctx, frameSeed) {
    ctx.fillStyle = "#06090c";
    ctx.fillRect(0, 0, STAGE_W, STAGE_H);

    // curtain with golden vertical streaks
    const r = rng(7);
    for (let i = 0; i < 46; i++) {
      const x = r() * STAGE_W;
      const w = 6 + r() * 26;
      const a = 0.12 + r() * 0.35;
      ctx.fillStyle = `rgba(${150 + Math.floor(r() * 80)},${105 + Math.floor(r() * 60)},40,${a})`;
      ctx.fillRect(x, 0, w, 300 + r() * 60);
    }

    // dealer: jacket, bright shirt, head, bow tie
    ctx.fillStyle = "#0a0a0e";
    ctx.beginPath();
    ctx.ellipse(640, 220, 250, 120, 0, Math.PI, 0);
    ctx.fill();
    ctx.fillStyle = "#e9e9ea"; // bright white shirt: a deliberate white-face false-positive hazard
    ctx.beginPath();
    ctx.moveTo(588, 100);
    ctx.lineTo(692, 100);
    ctx.lineTo(716, 190);
    ctx.lineTo(564, 190);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#c79b7b";
    ctx.beginPath();
    ctx.arc(640, 62, 38, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#1a1210";
    ctx.beginPath();
    ctx.arc(640, 44, 40, Math.PI, 0);
    ctx.fill();
    ctx.fillStyle = "#050505";
    ctx.fillRect(622, 104, 36, 12);

    // felt (teal) with a darker rim
    const fg = ctx.createRadialGradient(640, 470, 40, 640, 470, 520);
    fg.addColorStop(0, "#14707a");
    fg.addColorStop(1, "#06303a");
    ctx.fillStyle = "#24160c";
    ctx.beginPath();
    ctx.ellipse(640, 520, 640, 360, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.beginPath();
    ctx.ellipse(640, 530, 610, 330, 0, 0, Math.PI * 2);
    ctx.fill();

    // printed lettering
    ctx.textAlign = "center";
    ctx.font = "700 92px Georgia, serif";
    const gold = ctx.createLinearGradient(0, 280, 0, 360);
    gold.addColorStop(0, "#f4d36b");
    gold.addColorStop(1, "#b78a1e");
    ctx.fillStyle = gold;
    ctx.fillText("CASINO", 640, 360);
    ctx.font = "700 64px Georgia, serif";
    ctx.fillStyle = "#c4161c";
    ctx.fillText("HOLD'EM", 640, 430);

    // curved caption along the table rail
    const caption = "DEALER QUALIFIES WITH PAIR OF 4s OR BETTER";
    ctx.font = "700 24px Georgia, serif";
    ctx.fillStyle = "#e0c978";
    const radius = 430;
    const centerY = 1010;
    const total = caption.length;
    const span = 0.9;
    for (let i = 0; i < total; i++) {
      const ang = -Math.PI / 2 + (i / (total - 1) - 0.5) * span;
      ctx.save();
      ctx.translate(640 + radius * Math.cos(ang), centerY + radius * Math.sin(ang));
      ctx.rotate(ang + Math.PI / 2);
      ctx.fillText(caption[i], 0, 0);
      ctx.restore();
    }

    // film grain (seeded: a fixed look per frameSeed)
    if (state.grain > 0) {
      const gr = rng(1000 + frameSeed);
      for (let i = 0; i < 9000 * state.grain; i++) {
        const v = Math.floor(gr() * 255);
        ctx.fillStyle = `rgba(${v},${v},${v},0.06)`;
        ctx.fillRect(gr() * STAGE_W, gr() * STAGE_H, 1, 1);
      }
    }
  }

  // ---- overlay layer (cards, panels, captions) -----------------------------------------
  function visibleCards() {
    const hand = HANDS[state.hand];
    const at = STAGES.indexOf(state.stage);
    const out = { dealerBacks: false, dealerFaces: false, player: false, flop: false, turn: false, river: false };
    if (at >= 1) { out.player = true; out.dealerBacks = true; }
    if (at >= 2) out.flop = true;
    if (at >= 3) out.turn = true;
    if (at >= 4) out.river = true;
    if (at >= 5) { out.dealerFaces = true; out.dealerBacks = false; }
    return { hand, show: out };
  }

  function drawMiniCard(ctx, card, x, y) {
    const w = 22;
    const h = 30;
    const { rank, suit } = parseCard(card);
    ctx.fillStyle = "#fbfbfb";
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 2);
    ctx.fill();
    ctx.fillStyle = suit === "H" || suit === "D" ? "#d10a0a" : "#101010";
    ctx.font = "700 12px Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(rank, x + w / 2, y + 12);
    drawPip(ctx, suit, x + w / 2 - 4.5, y + 15, 9);
  }

  function drawPanel(ctx, x, y, label, cards, truth) {
    ctx.fillStyle = "rgba(20,24,28,0.82)";
    ctx.beginPath();
    ctx.roundRect(x, y, 152, 70, 4);
    ctx.fill();
    ctx.fillStyle = "#f2f2f2";
    ctx.font = "700 13px Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(label, x + 76, y + 15);
    cards.forEach((card, i) => {
      const cx = x + 8 + i * 28;
      drawMiniCard(ctx, card, cx, y + 22);
      truth.distractors.push([cx, y + 22, 22, 30]);
    });
  }

  function renderOverlay(ctx, truth) {
    const { hand, show } = visibleCards();
    const tilt = state.tilt;
    const step = state.spacing || (state.overlap > 1 ? 58 : 66);
    const startX = 640 - (5 * step - (step - CARD_W)) / 2;
    const tiltDeg = [-2.5, -1.2, 0, 1.2, 2.5].map((d) => (d * tilt * Math.PI) / 180);
    const arcDy = [7, 2, 0, 2, 7];

    if (show.dealerBacks || show.dealerFaces) {
      hand.dealer.forEach((card, i) => {
        placeCard(ctx, card, 584 + i * 70, 205, 0, show.dealerBacks, truth, `dealer_${i + 1}`);
      });
    }
    const boardSlots = ["flop_1", "flop_2", "flop_3", "turn", "river"];
    const shown = [show.flop, show.flop, show.flop, show.turn, show.river];
    boardSlots.forEach((slot, i) => {
      if (shown[i]) placeCard(ctx, hand.board[i], startX + i * step, 300 + arcDy[i], tiltDeg[i], false, truth, slot);
    });
    if (show.player) {
      hand.player.forEach((card, i) => placeCard(ctx, card, 584 + i * 70, 415, 0, false, truth, `player_${i + 1}`));
    }

    // summary strips (small card icons - distractors for a card detector)
    if (show.player) {
      const known = [...hand.player, ...(show.flop ? hand.board.slice(0, 3) : []), ...(show.turn ? [hand.board[3]] : []), ...(show.river ? [hand.board[4]] : [])].slice(0, 5);
      drawPanel(ctx, 150, 560, "Player", known, truth);
      if (show.dealerFaces) drawPanel(ctx, 150, 485, "Dealer", [...hand.dealer, ...hand.board.slice(0, 3)], truth);
    }

    ctx.textAlign = "center";
    ctx.fillStyle = "#f4f4f4";
    ctx.font = "700 26px Arial, sans-serif";
    ctx.fillText(state.stage === "complete" || state.stage === "empty" ? "NEXT GAME SOON" : "PLACE YOUR DECISION", 640, 668);
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillRect(0, 0, 300, 22);
    ctx.fillStyle = "#ffd34d";
    ctx.font = "700 12px Arial, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("LOCAL TEST FIXTURE - not a real game", 8, 15);
  }

  function renderStage(ctx, layers, frameSeed) {
    const truth = { cards: {}, distractors: [] };
    if (layers === "all" || layers === "background") drawBackground(ctx, frameSeed || 1);
    if (layers === "all" || layers === "overlay") renderOverlay(ctx, truth);
    return truth;
  }

  // ---- on-screen presentation ------------------------------------------------------------
  const stageEl = document.getElementById("stage");
  const fg = document.createElement("canvas");
  let bgCanvas = null; // offscreen (mixed) or on-screen (canvas mode)
  let bgVideo = null;
  let frameCounter = 1;

  function fit() {
    const s = Math.min(innerWidth / STAGE_W, innerHeight / STAGE_H);
    stageEl.style.width = `${STAGE_W * s}px`;
    stageEl.style.height = `${STAGE_H * s}px`;
    return s;
  }

  function redraw() {
    const s = fit();
    const dpr = devicePixelRatio || 1;
    fg.width = Math.round(STAGE_W * s * dpr);
    fg.height = Math.round(STAGE_H * s * dpr);
    const ctx = fg.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, fg.width, fg.height);
    ctx.scale(s * dpr, s * dpr);
    if (MODE === "canvas") {
      renderStage(ctx, "all", frameCounter);
    } else {
      renderStage(ctx, "overlay", frameCounter);
    }
  }

  function startBackground() {
    if (MODE === "canvas") {
      stageEl.append(fg);
      return;
    }
    bgCanvas = document.createElement("canvas");
    bgCanvas.width = STAGE_W;
    bgCanvas.height = STAGE_H;
    const bctx = bgCanvas.getContext("2d");
    const paint = () => {
      frameCounter += 1;
      drawBackground(bctx, frameCounter);
    };
    paint();
    bgVideo = document.createElement("video");
    bgVideo.muted = true;
    bgVideo.playsInline = true;
    bgVideo.srcObject = bgCanvas.captureStream(15);
    stageEl.append(bgVideo, fg);
    bgVideo.play().catch(() => {});
    setInterval(paint, 120);
  }

  // ---- frame export (pixel-exact, any viewport / DPR) ------------------------------------------
  async function renderFrame({ viewportWidth, viewportHeight, dpr, jpeg }) {
    const W = Math.round(viewportWidth * dpr);
    const H = Math.round(viewportHeight * dpr);
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    const s = Math.min(viewportWidth / STAGE_W, viewportHeight / STAGE_H);
    const offX = (viewportWidth - STAGE_W * s) / 2;
    const offY = (viewportHeight - STAGE_H * s) / 2;
    ctx.save();
    ctx.translate(offX * dpr, offY * dpr);
    ctx.scale(s * dpr, s * dpr);
    const truth = renderStage(ctx, "all", 99);
    ctx.restore();
    const toImage = (rect) => [(offX + rect[0] * s) * dpr, (offY + rect[1] * s) * dpr, rect[2] * s * dpr, rect[3] * s * dpr];

    let out = canvas;
    if (jpeg) {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", jpeg));
      const bmp = await createImageBitmap(blob);
      out = document.createElement("canvas");
      out.width = W;
      out.height = H;
      out.getContext("2d").drawImage(bmp, 0, 0);
    }
    const png = await new Promise((resolve) => out.toBlob(resolve, "image/png"));
    const cards = {};
    for (const [slot, c] of Object.entries(truth.cards)) {
      cards[slot] = { card: c.card, rect: toImage(c.rect), rankRect: toImage(c.rankRect), suitRect: toImage(c.suitRect) };
    }
    return {
      png,
      truth: {
        imageWidth: W,
        imageHeight: H,
        viewportWidth,
        viewportHeight,
        dpr,
        stageScale: s,
        state: { ...state },
        jpeg: jpeg || null,
        cards,
        distractors: truth.distractors.map(toImage),
      },
    };
  }

  async function upload(name, body) {
    const res = await fetch(`/__upload?name=${encodeURIComponent(name)}`, { method: "POST", body });
    if (!res.ok) throw new Error(`upload ${name} failed: ${res.status}`);
  }

  async function exportFrame(name, options) {
    const { png, truth } = await renderFrame(options);
    await upload(`${name}.png`, png);
    await upload(`${name}.json`, JSON.stringify(truth));
    return { name, imageWidth: truth.imageWidth, imageHeight: truth.imageHeight, cards: Object.keys(truth.cards).length };
  }

  async function exportAll(prefix = "", spacing = 0) {
    const ef = (n, o) => exportFrame(prefix + n, o);
    const done = [];
    const base = { viewportWidth: 1280, viewportHeight: 720, dpr: 1 };
    const set = (s) => Object.assign(state, { hand: "dealerWins", stage: "complete", tilt: 1, overlap: 1, grain: 1, spacing }, s);

    for (const hand of Object.keys(HANDS)) {
      for (const stage of ["flop", "turn", "river", "complete"]) {
        set({ hand, stage });
        done.push(await ef(`${hand}-${stage}`, base));
      }
    }
    set({ stage: "empty" });
    done.push(await ef("empty", base));
    set({ stage: "player" });
    done.push(await ef("player-only", base));

    set({});
    for (const [w, h, d] of [[1280, 585, 1.5], [1024, 576, 1], [1920, 1080, 1], [800, 450, 2]]) {
      done.push(await ef(`view-${w}x${h}@${d}`, { viewportWidth: w, viewportHeight: h, dpr: d }));
    }
    set({ tilt: 2 });
    done.push(await ef("stress-tilt", base));
    set({ overlap: 2 });
    done.push(await ef("stress-overlap", base));
    set({ overlap: 2, tilt: 2 });
    done.push(await ef("stress-overlap-tilt", base));
    set({});
    done.push(await ef("compress-q70", { ...base, jpeg: 0.7 }));
    done.push(await ef("compress-q40", { ...base, jpeg: 0.4 }));
    set({ grain: 3 });
    done.push(await ef("noise-high", base));
    set({});
    return done;
  }

  // Board-row spacing sweep: card pitch in stage px (cards are 62 wide, so pitch 66 = a 4px gap).
  async function exportSpacingSweep() {
    const done = [];
    const base = { viewportWidth: 1280, viewportHeight: 720, dpr: 1 };
    for (const spacing of [58, 62, 66, 70, 74, 78, 82, 90]) {
      Object.assign(state, { hand: "dealerWins", stage: "complete", tilt: 1, overlap: 1, grain: 1, spacing });
      done.push(await exportFrame(`spacing-${String(spacing).padStart(2, "0")}`, base));
    }
    Object.assign(state, { spacing: 0 });
    return done;
  }

  // CONTROL: a practice-page-style table - plain text cards ("8D") in 48x64 CSS px boxes,
  // 15px bold system-ui, the artwork the production recognizer was built for. Used to prove
  // the analysis harness CAN read cards when the artwork matches. Not evidence about the
  // real practice page (that was verified through real captures in Phases 25-26).
  async function renderPracticeControl({ viewportWidth, viewportHeight, dpr }) {
    const W = Math.round(viewportWidth * dpr);
    const H = Math.round(viewportHeight * dpr);
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.fillStyle = "#0b3d24";
    ctx.fillRect(0, 0, viewportWidth, viewportHeight);
    const g = ctx.createRadialGradient(viewportWidth / 2, viewportHeight / 2, 20, viewportWidth / 2, viewportHeight / 2, 420);
    g.addColorStop(0, "#0e5934");
    g.addColorStop(1, "#063018");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(viewportWidth / 2, viewportHeight / 2, 380, 230, 0, 0, Math.PI * 2);
    ctx.fill();

    const hand = HANDS.dealerWins;
    const rows = [
      ["dealer_1", "dealer_2"].map((slot, i) => [slot, hand.dealer[i]]),
      ["flop_1", "flop_2", "flop_3", "turn", "river"].map((slot, i) => [slot, hand.board[i]]),
      ["player_1", "player_2"].map((slot, i) => [slot, hand.player[i]]),
    ];
    const cards = {};
    const top = Math.round(viewportHeight / 2 - 150);
    rows.forEach((row, r) => {
      const total = row.length * 48 + (row.length - 1) * 8;
      const x0 = viewportWidth / 2 - total / 2;
      row.forEach(([slot, card], i) => {
        const x = x0 + i * 56;
        const y = top + r * 78;
        ctx.fillStyle = "#fdfdfd";
        ctx.beginPath();
        ctx.roundRect(x, y, 48, 64, 5);
        ctx.fill();
        const suit = card.slice(-1);
        ctx.fillStyle = suit === "H" || suit === "D" ? "#b40000" : "#111";
        ctx.font = "700 15px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(card, x + 24, y + 33);
        cards[slot] = { card, rect: [x * dpr, y * dpr, 48 * dpr, 64 * dpr], rankRect: null, suitRect: null };
      });
    });
    const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    return { png, truth: { imageWidth: W, imageHeight: H, viewportWidth, viewportHeight, dpr, kind: "practice-style control", cards, distractors: [] } };
  }

  async function exportPracticeControl(name, options) {
    const { png, truth } = await renderPracticeControl(options);
    await upload(`${name}.png`, png);
    await upload(`${name}.json`, JSON.stringify(truth));
    return { name, imageWidth: truth.imageWidth, imageHeight: truth.imageHeight };
  }

  // Frames at the exact image size of a real Chrome capture (1341x866), both as a 1x and a 1.5x
  // viewport, for the fixture at its DEFAULT board pitch (66), at the working pitch (74), and
  // the practice-style control - so crop geometry can be compared like for like.
  async function exportScaleFrames() {
    const done = [];
    for (const [vw, vh, d] of [[1341, 866, 1], [894, 577, 1.5]]) {
      const view = { viewportWidth: vw, viewportHeight: vh, dpr: d };
      Object.assign(state, { hand: "dealerWins", stage: "complete", tilt: 1, overlap: 1, grain: 1, spacing: 0 });
      done.push(await exportFrame(`u-fix66-${vw}x${vh}@${d}`, view));
      Object.assign(state, { spacing: 74 });
      done.push(await exportFrame(`u-fix74-${vw}x${vh}@${d}`, view));
      Object.assign(state, { spacing: 0 });
      done.push(await exportPracticeControl(`u-ctl-${vw}x${vh}@${d}`, view));
    }
    return done;
  }

  function probe() {
    return {
      mode: MODE,
      canvasCount: document.querySelectorAll("canvas").length,
      videoCount: document.querySelectorAll("video").length,
      domSlotCount: document.querySelectorAll("[data-slot]").length,
      innerWidth,
      innerHeight,
      devicePixelRatio,
      stageCssWidth: stageEl.getBoundingClientRect().width,
      stageCssHeight: stageEl.getBoundingClientRect().height,
    };
  }

  function setState(next) {
    Object.assign(state, next);
    redraw();
  }

  startBackground();
  redraw();
  addEventListener("resize", redraw);

  if (params.get("controls") === "1") {
    const bar = document.getElementById("controls");
    bar.classList.add("on");
    for (const stage of STAGES) {
      const b = document.createElement("button");
      b.textContent = stage;
      b.onclick = () => setState({ stage });
      bar.append(b);
    }
    for (const hand of Object.keys(HANDS)) {
      const b = document.createElement("button");
      b.textContent = hand;
      b.onclick = () => setState({ hand });
      bar.append(b);
    }
  }

  window.liveLike = { HANDS, STAGES, SLOT_ORDER, state, setState, probe, exportFrame, exportAll, exportSpacingSweep, exportScaleFrames, exportPracticeControl, renderFrame };
})();
