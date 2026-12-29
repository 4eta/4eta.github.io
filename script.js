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

/* ---------- 1-bit chick ----------
   画面を正方形のドットに区切り、各ドットを白か黒の2値だけで塗る。
   ひよこは白または黒のシルエットで、白黒の反転・ワイプ・左右分割と重ね合わせ、
   ショットを順に再生する（約21秒でループ）。

   ?t=12.5 でその時刻のコマを静止表示できる（表示確認用）。 */

(() => {
  const data = window.CHICK;
  const canvas = document.querySelector("#stage");
  if (!data || !canvas || !canvas.getContext) return;
  const ctx = canvas.getContext("2d", { alpha: false });

  // 紙と墨の色は styles.css の --paper / --ink から読む。ImageData に書くため ABGR (リトルエンディアン) にする
  const rootStyle = getComputedStyle(document.documentElement);
  const abgr = (name, fallback) => {
    const hex = rootStyle.getPropertyValue(name).trim() || fallback;
    const [r, g, b] = [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16));
    return (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
  };
  const PAPER = abgr("--paper", "#e9e6df");
  const INK = abgr("--ink", "#161616");
  const INK_LUM = 200;               // 補間した明度がこれ未満ならひよこの内側（build_frames.py の SIL_LUM と揃える）
  const FPS = 24;

  const narrowQuery = window.matchMedia("(max-width: 800px)");
  const stillQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

  let dot = 6, dpr = 1, cols = 0, rows = 0;
  let L = null;                      // レイアウト（ショットの配置基準）
  let sil, seed;                     // sil: このコマでひよこが占めるドット
  let bitmap, bitCtx, bitImage, bitPixels;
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

  // ref: グループ内で揃える基準の高さ / floor: いちばん低いポーズの浮き上がり（=地面）
  const G = Object.fromEntries(Object.entries(data.groups).map(([name, ids]) => {
    const sprites = ids.map((id) => data.sprites[id]);
    return [name, {
      ids,
      ref: Math.max(...sprites.map((s) => s.h)),
      floor: Math.min(...sprites.map((s) => s.lift)),
    }];
  }));
  const cycle = (g, t, rate) => g.ids[Math.floor(t * rate) % g.ids.length];
  const pick = (g, seq, t, rate) => g.ids[seq[Math.min(Math.floor(t * rate), seq.length - 1)]];

  /* ---------- 準備 ---------- */

  function resize() {
    // キャンバスは CSS で画面いっぱい (inset: 0) に広げ、その実寸に合わせて描く
    const vw = canvas.clientWidth || window.innerWidth;
    const vh = canvas.clientHeight || window.innerHeight;
    const narrow = narrowQuery.matches;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    dot = Math.round(Math.min(Math.max(vh / (narrow ? 130 : 150), 4), 8));
    cols = Math.ceil(vw / dot);
    rows = Math.ceil(vh / dot);

    canvas.width = Math.round(vw * dpr);
    canvas.height = Math.round(vh * dpr);

    // 1ドット = 1ピクセルの小さな画像に描き、ぼかさずに拡大して貼る
    bitmap = document.createElement("canvas");
    bitmap.width = cols;
    bitmap.height = rows;
    bitCtx = bitmap.getContext("2d");
    bitImage = bitCtx.createImageData(cols, rows);
    bitPixels = new Uint32Array(bitImage.data.buffer);

    const n = cols * rows;
    sil = new Uint8Array(n);
    seed = new Float32Array(n);
    for (let i = 0; i < n; i += 1) seed[i] = hash(i * 7 + 3);

    // 中央のリンク列（約30rem）を避けた左右の余白の中心に立たせる
    const colPx = Math.min(30 * 16, vw - 40);
    const side = (vw - colPx) / 2;
    const wide = !narrow && side > 260;
    L = {
      W: cols,
      H: rows,
      cx: cols / 2,
      wide,
      gy: wide ? Math.round(rows * 0.9) : rows - 4,
      sx: wide ? (vw - side / 2) / dot : cols * 0.62,
      lx: wide ? side / 2 / dot : cols * 0.38,
      size: wide ? Math.min(rows * 0.5, (side * 1.05) / dot) : rows * 0.32,
    };

    cache.clear();
  }

  /* ---------- スプライトをドットに落とす ---------- */

  function raster(id, g, tall, flip) {
    const key = `${id}|${tall.toFixed(2)}|${flip ? 1 : 0}`;
    const hit = cache.get(key);
    if (hit) return hit;

    const s = data.sprites[id];
    const k = tall / g.ref;            // シート1px = k ドット
    const gr = Math.max(1, Math.ceil(s.h * k));
    const gc = Math.max(1, Math.ceil(s.w * k));
    const mask = new Uint8Array(gc * gr);
    const lum = (x, y) => (x < 0 || y < 0 || x >= s.w || y >= s.h ? 255 : parseInt(s.l[y * s.w + x], 16) * 16 + 8);
    for (let r = 0; r < gr; r += 1) {
      // ドットの中心で明度を双線形補間してから白黒に分けると、拡大しても輪郭がなめらか
      const y = s.h - (gr - r - 0.5) / k - 0.5;
      const y0 = Math.floor(y), fy = y - y0;
      for (let c = 0; c < gc; c += 1) {
        let x = (c + 0.5) / k;
        if (flip) x = s.w - x;
        x -= 0.5;
        const x0 = Math.floor(x), fx = x - x0;
        const top = lum(x0, y0) * (1 - fx) + lum(x0 + 1, y0) * fx;
        const bottom = lum(x0, y0 + 1) * (1 - fx) + lum(x0 + 1, y0 + 1) * fx;
        if (top * (1 - fy) + bottom * fy < INK_LUM) mask[r * gc + c] = 1;
      }
    }
    const out = {
      gc, gr, mask,
      ax: (flip ? s.w - s.fx : s.fx) * k,
      lift: (s.lift - g.floor) * k,
    };
    cache.set(key, out);
    return out;
  }

  /* ---------- 1コマぶんの指示を集める ---------- */

  function makeFrame() {
    return {
      inv: null,      // (c, r) => 反転するか
      dissolve: 0,    // ひよこのドットをランダムに消す割合
      put(g, id, o) {
        const sprite = raster(id, g, o.h, o.flip);
        const left = Math.round(o.x - sprite.ax);
        const top = Math.round(o.y - (o.lift || 0) - sprite.lift) - sprite.gr;
        for (let r = 0; r < sprite.gr; r += 1) {
          const y = top + r;
          if (y < 0 || y >= rows) continue;
          for (let c = 0; c < sprite.gc; c += 1) {
            const x = left + c;
            if (x >= 0 && x < cols && sprite.mask[r * sprite.gc + c]) sil[y * cols + x] = 1;
          }
        }
      },
    };
  }

  /* ---------- ショット ----------
     t はショット内の経過秒。F.put でひよこを置き、F.inv で白黒反転の形を決める。
     ひよこは常に「その場所の地の色の反対」で塗られる。 */

  // 横縞のブラインド状に反転させるトランジション（p: 0→1 で閉じていく）
  const bars = (p, n) => (c, r) => ((r % n) + 0.5) / n < p;
  // 歩くひよこの背中側から右を黒く塗るときの境目（ひよこ自体には重ねない）
  const trailOf = (x) => x + L.size * 0.5;

  const SHOTS = [
    {
      // 白い画面がブラインドで黒に変わり、白いひよこが駆け抜ける
      // （2周目以降は前のショットのカーテンで既に黒いので、ブラインドなしで始まる）
      dur: 3.9,
      run(t, F, loop) {
        F.inv = loop === 0 ? bars(ease((t - 0.3) / 0.45), 6) : () => true;
        const x = lerp(-L.W * 0.12, L.W * 1.12, (t - 0.7) / 3.2);
        F.put(G.run, cycle(G.run, t, 12), { x, y: L.gy, h: L.size });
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
        F.put(G.jump, pick(G.jump, seq, t, 10), { x, y: L.gy, h: L.size, lift });
        const cy = L.gy - lift - L.size * 0.5;
        const radius = ease((t - 0.85) / 0.7) * Math.hypot(L.W, L.H);
        F.inv = (c, r) => Math.hypot(c - x, r - cy) > radius;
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
        F.put(G.think, id, { x: L.wide ? L.lx : L.W * 0.26, y: L.gy, h, flip: true });
        F.put(G.think, id, { x: L.wide ? L.sx : L.W * 0.74, y: L.gy, h });
      },
    },
    {
      // 白に戻ってお仕事（動きを抑える設定では、このショットを静止画として出す）
      dur: 3.6,
      still: 1.2,
      run(t, F) {
        F.put(G.work, cycle(G.work, t, 1.7), { x: L.sx, y: L.gy, h: L.size });
      },
    },
    {
      // 左へ歩く。通ったあとが黒く塗られていく
      dur: 3.2,
      run(t, F) {
        const x = lerp(L.sx, L.lx, ease(t / 2.9));
        F.put(G.walk, cycle(G.walk, t, 10), { x, y: L.gy, h: L.size });
        const edge = lerp(L.W + 2, trailOf(x), ease(t / 0.6));
        F.inv = (c) => c > edge;
      },
    },
    {
      // 黒いままその場でしょんぼりして寝ころぶ。ドットがぱらぱらと消えたあと、
      // 右側の黒がカーテンのように左へ引ききって、黒い画面のまま最初のショットに戻る
      dur: 4.3,
      run(t, F) {
        const edge = lerp(trailOf(L.lx), -2, ease((t - 3.7) / 0.55));
        F.inv = (c) => c > edge;
        const seq = [0, 0, 0, 1, 2, 3, 4, 5, 6, 7];
        F.put(G.sleep, pick(G.sleep, seq, t, 3.4), { x: L.lx, y: L.gy, h: L.size * 0.84 });
        F.dissolve = ease((t - 3.0) / 0.7);
      },
    },
  ];
  const TOTAL = SHOTS.reduce((s, shot) => s + shot.dur, 0);
  const STILL = SHOTS.reduce((acc, shot) => {
    if (acc.found) return acc;
    if (shot.still !== undefined) return { at: acc.at + shot.still, found: true };
    return { at: acc.at + shot.dur, found: false };
  }, { at: 0, found: false }).at;

  /* ---------- 描く ---------- */

  function render(T) {
    const loop = Math.floor(T / TOTAL);   // 何周目か（0 = ページを開いて最初の1周）
    let t = T - loop * TOTAL;
    let shot = SHOTS[0];
    for (const s of SHOTS) {
      if (t < s.dur) { shot = s; break; }
      t -= s.dur;
    }

    sil.fill(0);
    const F = makeFrame();
    shot.run(t, F, loop);

    // 各ドット = 地の反転 XOR ひよこ
    const invFn = F.inv;
    for (let r = 0; r < rows; r += 1) {
      const row = r * cols;
      for (let c = 0; c < cols; c += 1) {
        const i = row + c;
        let on = invFn && invFn(c, r) ? 1 : 0;
        if (sil[i] && !(F.dissolve && seed[i] < F.dissolve)) on ^= 1;
        bitPixels[i] = on ? INK : PAPER;
      }
    }
    bitCtx.putImageData(bitImage, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const size = Math.round(dot * dpr);
    ctx.drawImage(bitmap, 0, 0, cols * size, rows * size);
  }

  /* ---------- 再生 ---------- */

  resize();

  const seek = parseFloat(new URLSearchParams(location.search).get("t"));
  let T = 0;
  let paused = false;

  if (Number.isFinite(seek) || stillQuery.matches) {
    // 静止表示: 指定時刻、または動きを抑える設定では「お仕事」のコマ
    T = Number.isFinite(seek) ? seek : STILL;
    paused = true;
    render(T);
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
        render(T);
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
      if (paused) render(T);
    }, 150);
  });
})();
