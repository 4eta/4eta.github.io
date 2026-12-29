/* ---------- reveal ---------- */

const revealElements = document.querySelectorAll(".reveal");

if ("IntersectionObserver" in window) {
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.12 },
  );

  revealElements.forEach((element) => observer.observe(element));
} else {
  revealElements.forEach((element) => element.classList.add("is-visible"));
}

/* ---------- 1 / 0 / 8 field ----------
   画面全体を 1 / 0 / 8 の数字で敷き詰め、ひよこの形にあたるセルだけを「点灯」させる。
   消えているセルはごく薄く、点いたセルは濃さに応じて 1(淡) / 0(中) / 8(濃) を使う。
   白黒の反転・ワイプ・シルエットを組み合わせたショットを順に再生する（約29秒でループ）。

   ?t=12.5 でその時刻のコマを静止表示できる（表示確認用）。 */

(() => {
  const data = window.CHICK;
  const canvas = document.querySelector("#stage");
  if (!data || !canvas || !canvas.getContext) return;
  const ctx = canvas.getContext("2d", { alpha: false });

  const PAPER = "#ffffff";
  const INK = "#0c0c0d";
  const GLYPHS = ["1", "0", "8"];
  const FPS = 24;
  const ALPHA_STEPS = 16;

  // セル1つの濃さ（点灯時）。1 / 0 / 8 の順に濃くなる
  const SHADE_ALPHA = [0, 0.42, 0.66, 0.92];
  const SIL_ALPHA = [0, 0.22, 0.3, 0.46];   // シルエットの内側では数字を控えめに
  const FIELD_ALPHA = 0.075;

  const narrowQuery = window.matchMedia("(max-width: 800px)");
  const stillQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

  let cw = 8, ch = 13, dpr = 1, cols = 0, rows = 0;
  let atlas = null, tileW = 0, tileH = 0;
  let L = null;                       // レイアウト（ショットの配置基準）
  let field, heat, ghost, prev, lvl, sil, seed, drawn, dirty;
  const cache = new Map();

  /* ---------- 小道具 ---------- */

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const ease = (v) => { v = clamp01(v); return v * v * (3 - 2 * v); };
  const lerp = (a, b, v) => a + (b - a) * v;
  const hash = (i) => {
    let x = (i ^ 0x9e3779b9) * 0x85ebca6b;
    x = (x ^ (x >>> 13)) * 0xc2b2ae35;
    return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
  };
  const group = (name) => {
    const ids = data.groups[name];
    const sprites = ids.map((id) => data.sprites[id]);
    // 浮き上がりは、グループの中でいちばん低いポーズを地面として測る
    return {
      ids,
      ref: Math.max(...sprites.map((s) => s.h)),
      floor: Math.min(...sprites.map((s) => s.lift)),
    };
  };
  const G = Object.fromEntries(Object.keys(data.groups).map((k) => [k, group(k)]));
  const cycle = (g, t, rate) => g.ids[Math.floor(t * rate) % g.ids.length];
  const pick = (g, seq, t, rate) => g.ids[seq[Math.min(Math.floor(t * rate), seq.length - 1)]];

  /* ---------- 準備 ---------- */

  function buildAtlas() {
    // 数字3種 × 色2種(墨/紙) × 濃さ16段階 を1枚に焼いておき、drawImage で貼る
    tileW = Math.round(cw * dpr);
    tileH = Math.round(ch * dpr);
    atlas = document.createElement("canvas");
    atlas.width = tileW * ALPHA_STEPS;
    atlas.height = tileH * GLYPHS.length * 2;
    const a = atlas.getContext("2d");
    const mono = getComputedStyle(document.documentElement).getPropertyValue("--mono");
    a.font = `500 ${Math.round(ch * 0.92 * dpr)}px ${mono}`;
    a.textAlign = "center";
    a.textBaseline = "middle";
    for (let g = 0; g < GLYPHS.length; g += 1) {
      for (let color = 0; color < 2; color += 1) {
        a.fillStyle = color ? PAPER : INK;
        for (let s = 0; s < ALPHA_STEPS; s += 1) {
          a.globalAlpha = (s + 1) / ALPHA_STEPS;
          a.fillText(GLYPHS[g], s * tileW + tileW / 2, (g * 2 + color) * tileH + tileH * 0.54);
        }
      }
    }
  }

  function resize() {
    // キャンバスは CSS で画面いっぱい (inset: 0) に広げ、その実寸に合わせて描く
    const vw = canvas.clientWidth || window.innerWidth;
    const vh = canvas.clientHeight || window.innerHeight;
    const narrow = narrowQuery.matches;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    ch = Math.round(Math.min(Math.max(vh / (narrow ? 64 : 68), 9), 15));
    cw = Math.max(5, Math.round(ch * 0.6));
    cols = Math.ceil(vw / cw);
    rows = Math.ceil(vh / ch);

    canvas.width = Math.round(vw * dpr);
    canvas.height = Math.round(vh * dpr);

    const n = cols * rows;
    field = new Uint8Array(n);
    heat = new Float32Array(n);
    ghost = new Uint8Array(n);
    prev = new Uint8Array(n);
    lvl = new Uint8Array(n);
    sil = new Uint8Array(n);
    seed = new Float32Array(n);
    drawn = new Int16Array(n).fill(-1);   // -1 = 未描画（次のコマで必ず描く）
    dirty = new Int32Array(n);
    for (let i = 0; i < n; i += 1) {
      seed[i] = hash(i * 7 + 3);
      field[i] = Math.floor(hash(i) * 3);
    }

    // 中央のリンク列（約30rem）を避けた左右の余白の中心に立たせる
    const colPx = Math.min(30 * 16, vw - 40);
    const side = (vw - colPx) / 2;
    const wide = !narrow && side > 260;
    L = {
      W: cols,
      H: rows,
      cx: cols / 2,
      wide,
      gy: wide ? Math.round(rows * 0.9) : rows - 2,
      sx: wide ? (vw - side / 2) / cw : cols * 0.62,
      lx: wide ? side / 2 / cw : cols * 0.38,
      size: wide ? Math.min(rows * 0.5, (side * 1.05) / ch) : rows * 0.32,
      big: wide ? rows * 0.82 : rows * 0.5,
    };

    cache.clear();
    buildAtlas();
  }

  /* ---------- スプライトをセルに落とす ---------- */

  function raster(id, rowsTall, ref, floor, flip) {
    const key = `${id}|${rowsTall.toFixed(2)}|${ref}|${flip ? 1 : 0}`;
    const hit = cache.get(key);
    if (hit) return hit;

    const s = data.sprites[id];
    const k = rowsTall / ref;          // シート1px = k 行
    const kx = (k * ch) / cw;          // シート1px = kx 列
    const gr = Math.max(1, Math.ceil(s.h * k));
    const gc = Math.max(1, Math.ceil(s.w * kx));
    const out = { gc, gr, lvl: new Uint8Array(gc * gr), sil: new Uint8Array(gc * gr) };
    const lum = (x, y) => {
      if (x < 0 || y < 0 || x >= s.w || y >= s.h) return 255;
      return parseInt(s.l[(y | 0) * s.w + (x | 0)], 16) * 16 + 8;
    };
    for (let r = 0; r < gr; r += 1) {
      for (let c = 0; c < gc; c += 1) {
        // セルの中を3×3点で拾い、平均の明るさと「インクの割合」を求める
        let sum = 0, inked = 0;
        for (let sy = 0; sy < 3; sy += 1) {
          for (let sx = 0; sx < 3; sx += 1) {
            const y = s.h - (gr - r - (sy + 0.5) / 3) / k;
            let x = (c + (sx + 0.5) / 3) / kx;
            if (flip) x = s.w - x;
            const v = lum(x, y);
            sum += v;
            if (v < 238) inked += 1;
          }
        }
        const avg = sum / 9;
        const i = r * gc + c;
        out.lvl[i] = avg > 238 ? 0 : avg > 150 ? 1 : avg > 105 ? 2 : 3;
        out.sil[i] = inked >= 5 ? 1 : 0;
      }
    }
    out.ax = (flip ? s.w - s.fx : s.fx) * kx;
    out.lift = (s.lift - floor) * k;
    cache.set(key, out);
    return out;
  }

  /* ---------- 1コマぶんの指示を集める ---------- */

  function makeFrame() {
    return {
      field: 1,       // 背景の数字の出具合 (0..1)
      flips: 0.02,    // 1コマで入れ替わる背景の数字の割合
      inv: null,      // (c, r) => 反転するか
      dissolve: 0,    // 点灯セルをランダムに消す割合
      put(groupObj, id, o) {
        const g = raster(id, o.h, groupObj.ref, groupObj.floor, o.flip);
        const left = Math.round(o.x - g.ax);
        const top = Math.round(o.y - (o.lift || 0) - g.lift) - g.gr;
        const silMode = o.mode === "sil";
        const reveal = o.reveal === undefined ? 1 : o.reveal;
        for (let r = 0; r < g.gr; r += 1) {
          const y = top + r;
          if (y < 0 || y >= rows || r / g.gr >= reveal) continue;
          for (let c = 0; c < g.gc; c += 1) {
            const x = left + c;
            if (x < 0 || x >= cols) continue;
            const v = g.lvl[r * g.gc + c];
            if (!v) continue;
            const i = y * cols + x;
            if (v > lvl[i]) lvl[i] = v;
            if (silMode && g.sil[r * g.gc + c]) sil[i] = 1;
          }
        }
      },
    };
  }

  /* ---------- ショット ----------
     t はショット内の経過秒。F.put で置き、F.inv で白黒反転の形を決める。 */

  const bars = (p, n, vertical) => (c, r) => {
    // ブラインド状に反転させるトランジション
    const u = vertical ? c : r;
    return ((u % n) + 0.5) / n < p;
  };

  const SHOTS = [
    {
      // 背景の数字がぽつぽつ点き、上から走査線でひよこが現れる
      dur: 3.4,
      run(t, F) {
        F.field = ease(t / 0.9);
        const seq = [0, 0, 0, 0, 1, 0, 0, 0, 2, 3, 0, 1, 0, 4, 5, 0];
        F.put(G.idle, pick(G.idle, seq, Math.max(0, t - 1.3), 7), {
          x: L.sx, y: L.gy, h: L.size, mode: "shade", reveal: (t - 0.6) / 0.7,
        });
      },
    },
    {
      // 大きなシルエットでくるくる回り、最後にブラインドで黒へ
      dur: 2.6,
      run(t, F) {
        F.put(G.spin, cycle(G.spin, t, 12), { x: L.cx, y: L.gy, h: L.big, mode: "sil" });
        if (t > 2.1) F.inv = bars(ease((t - 2.1) / 0.45), 6, false);
      },
    },
    {
      // 黒地を白いシルエットが駆け抜ける
      dur: 3.2,
      run(t, F) {
        F.inv = () => true;
        const x = lerp(-L.W * 0.12, L.W * 1.12, t / 3.2);
        F.put(G.run, cycle(G.run, t, 12), { x, y: L.gy, h: L.size, mode: "sil" });
      },
    },
    {
      // ためて跳ぶ。てっぺんで円が広がって白に戻る
      dur: 2.4,
      run(t, F) {
        const x = L.wide ? L.sx : L.cx;
        const seq = [0, 0, 0, 0, 0, 1, 1, 2, 2, 2, 2, 3, 3, 4];
        const air = clamp01((t - 0.5) / 0.9);
        const lift = Math.sin(air * Math.PI) * L.size * 0.35;
        F.put(G.jump, pick(G.jump, seq, t, 10), { x, y: L.gy, h: L.size, lift, mode: "sil" });
        const cy = L.gy - lift - L.size * 0.5;
        const radius = ease((t - 0.85) / 0.7) * Math.hypot(L.W * 0.6, L.H) * 1.05;
        F.inv = (c, r) => Math.hypot((c - x) * (cw / ch), r - cy) > radius;
      },
    },
    {
      // 左右で白黒を分け、鏡合わせで考えごと
      dur: 3.4,
      run(t, F) {
        const edge = lerp(L.W, L.cx, ease(t / 0.45));
        F.inv = (c) => c < edge;
        const id = pick(G.think, [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5], t, 3.6);
        const h = L.wide ? L.size : L.size * 0.8;
        const lx = L.wide ? L.lx : L.W * 0.26;
        const rx = L.wide ? L.sx : L.W * 0.74;
        F.put(G.think, id, { x: lx, y: L.gy, h, mode: "sil", flip: true });
        F.put(G.think, id, { x: rx, y: L.gy, h, mode: "sil" });
      },
    },
    {
      // 白に戻ってお仕事。背景の数字がせわしなく入れ替わる
      dur: 3.6,
      run(t, F) {
        F.flips = 0.12;
        F.put(G.work, cycle(G.work, t, 1.7), { x: L.sx, y: L.gy, h: L.size, mode: "shade" });
      },
    },
    {
      // 左へ歩く。通ったあとが黒く塗られていく
      dur: 3.2,
      run(t, F) {
        const x = lerp(L.sx, L.lx, ease(t / 2.9));
        F.put(G.walk, cycle(G.walk, t, 10), { x, y: L.gy, h: L.size, mode: "shade" });
        const trail = x + L.size * 0.35;
        const edge = t < 0.6 ? lerp(L.W + 2, trail, ease(t / 0.6)) : t > 2.75 ? lerp(trail, -2, ease((t - 2.75) / 0.4)) : trail;
        F.inv = (c) => c > edge;
      },
    },
    {
      // 黒地で手を振る
      dur: 2.8,
      run(t, F) {
        F.inv = () => true;
        const seq = [0, 0, 1, 1, 0, 1, 1, 0, 1, 1, 3, 3, 3, 3];
        F.put(G.wave, pick(G.wave, seq, t, 5), { x: L.lx, y: L.gy, h: L.size * 1.08, mode: "shade" });
      },
    },
    {
      // ブラインドで白に戻り、しょんぼりして寝ころぶ。最後は数字ごと消えていく
      dur: 3.8,
      run(t, F) {
        F.inv = bars(1 - ease(t / 0.5), 8, true);
        const seq = [0, 0, 0, 1, 2, 3, 4, 5, 6, 7];
        F.put(G.sleep, pick(G.sleep, seq, t, 3.4), { x: L.lx, y: L.gy, h: L.size * 0.84, mode: "shade" });
        F.dissolve = ease((t - 3.0) / 0.7);
        F.field = 1 - ease((t - 3.1) / 0.7);
      },
    },
  ];
  const TOTAL = SHOTS.reduce((s, shot) => s + shot.dur, 0);

  /* ---------- 描く ---------- */

  function render(T, live) {
    let t = ((T % TOTAL) + TOTAL) % TOTAL;
    let shot = SHOTS[0];
    for (const s of SHOTS) {
      if (t < s.dur) { shot = s; break; }
      t -= s.dur;
    }

    lvl.fill(0);
    sil.fill(0);
    const F = makeFrame();
    shot.run(t, F);

    const n = cols * rows;
    if (live) {
      // 背景の数字を少しずつ入れ替える（ときどき一瞬だけ光らせる）
      const flips = Math.round(n * F.flips);
      for (let k = 0; k < flips; k += 1) {
        const i = (Math.random() * n) | 0;
        field[i] = (Math.random() * 3) | 0;
        if (Math.random() < 0.06) { heat[i] = 0.7; ghost[i] = field[i] + 1; }
      }
    }

    // 各セルの見た目を1つの数にまとめ、前のコマから変わったセルだけを描き直す
    // code = 地の色(1bit) + 数字(2bit) + 濃さ(4bit)。数字なしは 0/1
    const invFn = F.inv;
    let dn = 0;
    for (let r = 0; r < rows; r += 1) {
      const row = r * cols;
      for (let c = 0; c < cols; c += 1) {
        const i = row + c;
        let v = lvl[i];
        if (v && F.dissolve && seed[i] < F.dissolve) { v = 0; sil[i] = 0; }
        const on = (invFn && invFn(c, r) ? 1 : 0) ^ sil[i];

        let glyph = 0, alpha = 0;
        if (v) {
          glyph = v - 1;
          alpha = sil[i] ? SIL_ALPHA[v] : SHADE_ALPHA[v];
          if (!prev[i]) alpha = 1;                           // 点いた瞬間だけ強く光る
        } else {
          if (prev[i]) { heat[i] = 1; ghost[i] = prev[i]; }  // 消えた直後は残像
          const h = heat[i];
          glyph = h > 0.05 ? ghost[i] - 1 : field[i];
          alpha = (seed[i] < F.field ? FIELD_ALPHA : 0) + h * 0.4;
        }
        prev[i] = v;

        const step = alpha <= 0.01 ? -1 : Math.min(ALPHA_STEPS - 1, Math.max(0, Math.round(alpha * ALPHA_STEPS) - 1));
        const code = step < 0 ? on : 2 + ((glyph * ALPHA_STEPS + step) << 1) + on;
        if (code !== drawn[i]) { drawn[i] = code; dirty[dn] = i; dn += 1; }
      }
    }

    const X = (c) => Math.round(c * cw * dpr);
    const Y = (r) => Math.round(r * ch * dpr);
    for (let pass = 0; pass < 2; pass += 1) {
      ctx.fillStyle = pass ? INK : PAPER;
      for (let k = 0; k < dn; k += 1) {
        const i = dirty[k];
        if ((drawn[i] & 1) !== pass) continue;
        const c = i % cols, r = (i / cols) | 0;
        ctx.fillRect(X(c), Y(r), X(c + 1) - X(c), Y(r + 1) - Y(r));
      }
    }
    for (let k = 0; k < dn; k += 1) {
      const i = dirty[k];
      const code = drawn[i];
      if (code < 2) continue;
      const on = code & 1;
      const gs = (code - 2) >> 1;
      const glyph = (gs / ALPHA_STEPS) | 0;
      const step = gs % ALPHA_STEPS;
      const c = i % cols, r = (i / cols) | 0;
      ctx.drawImage(atlas, step * tileW, (glyph * 2 + on) * tileH, tileW, tileH, X(c), Y(r), tileW, tileH);
    }

    if (live) for (let i = 0; i < n; i += 1) if (heat[i]) heat[i] = heat[i] < 0.03 ? 0 : heat[i] * 0.6;
  }

  /* ---------- 再生 ---------- */

  resize();

  const seek = parseFloat(new URLSearchParams(location.search).get("t"));
  let T = 0;
  let paused = false;

  if (Number.isFinite(seek) || stillQuery.matches) {
    // 静止表示: 指定時刻、または動きを抑える設定では最初のショットの落ち着いたコマ
    T = Number.isFinite(seek) ? seek : 3.2;
    paused = true;
    render(T, false);
  } else {
    let last = performance.now();
    let acc = 0;
    const tick = (now) => {
      acc += Math.min(now - last, 250);
      last = now;
      if (acc >= 1000 / FPS) {
        const steps = Math.floor(acc / (1000 / FPS));
        acc -= steps * (1000 / FPS);
        T += steps / FPS;
        render(T, true);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resize();
      if (paused) render(T, false);
    }, 150);
  });

  // フォントが届いたら数字を焼き直す
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      buildAtlas();
      drawn.fill(-1);
      if (paused) render(T, false);
    });
  }
})();
