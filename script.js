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

/* ---------- chick stage ----------
   frames.js が持つ文字グリッド（' ' / '1' / '0' / '8' の3段階の濃さ）を、
   等幅の <pre> に流し込んで再生する。
   左から右へ歩き、登場直後・画面の真ん中・退場直前の3か所で立ち止まって手を振る。 */

(() => {
  const data = window.CHICK_FRAMES;
  const stage = document.querySelector("#stage");
  const sprite = document.querySelector("#stage-sprite");
  const ground = document.querySelector("#stage-ground");
  if (!data || !stage || !sprite || !ground) return;

  const FPS = 10;
  const CROSSING_SECONDS = 9;    // 画面を横切るのにかけたい秒数（歩幅の破綻しない範囲で）
  const REST_FRAMES = 26;        // 画面外に消えてから、また入ってくるまでの間

  const narrow = window.matchMedia("(max-width: 800px)");
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");

  let set = narrow.matches ? data.narrow : data.wide;
  let cellW = 8;        // 補正後の1セル幅(px)
  let scaleX = 1;       // フォント実測との歪み補正
  let viewCols = 120;
  let step = 2;         // 1コマあたりの前進セル数

  let scene = "walk";
  let frame = 0;
  let resting = 0;
  let x = -set.cols;
  let waypoints = [];   // まだ手を振っていない位置（セル）

  function measure() {
    const probe = document.createElement("pre");
    probe.className = "stage-sprite";
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.transform = "none";
    probe.textContent = `${"0".repeat(20)}\n${"0".repeat(20)}`;
    stage.appendChild(probe);
    const rect = probe.getBoundingClientRect();
    const rawW = rect.width / 20;
    const rawH = rect.height / 2;
    probe.remove();

    // フレームは「1セル = 高さ×charAspect の幅」を前提に生成しているので、
    // 実フォントの字送りとの差を scaleX で吸収する
    cellW = set.charAspect * rawH;
    scaleX = rawW > 0 ? cellW / rawW : 1;
    viewCols = Math.ceil(window.innerWidth / cellW);
    // 狭い画面でも一瞬で横切らないよう、横断時間を基準に歩幅を決める
    step = Math.min(Math.max(viewCols / (FPS * CROSSING_SECONDS), 1.2), 2.4);
  }

  function drawGround() {
    // 地面もひよこと同じ 1 / 0 / 8 だけで、まばらに敷く
    const cells = [];
    for (let i = 0; i < viewCols + 4; i += 1) {
      cells.push(i % 11 === 0 ? "8" : i % 7 === 0 ? "0" : i % 3 === 0 ? "1" : " ");
    }
    ground.textContent = cells.join("");
    ground.style.transform = `scaleX(${scaleX})`;
  }

  function render() {
    sprite.textContent = set[scene][frame];
    sprite.style.transform = `translateX(${Math.round(x * cellW)}px) scaleX(${scaleX})`;
  }

  // 手を振る位置: 全身が入りきった直後 / 画面の真ん中 / 右端に収まる直前
  // 3つめは歩幅ぶん行き過ぎても全身が見えるよう、少し内側に置く
  function plan() {
    const last = Math.max(0, viewCols - set.cols - 2 * step);
    waypoints = [0, last / 2, last].filter((at) => at >= x);
  }

  function advance() {
    if (resting > 0) {
      resting -= 1;
      return;
    }

    if (scene === "wave") {
      frame += 1;
      if (frame >= set.wave.length) {
        scene = "walk";
        frame = 0;
      }
      return;
    }

    if (waypoints.length && x >= waypoints[0]) {
      waypoints.shift();
      scene = "wave";
      frame = 0;
      return;
    }

    x += step;
    frame = (frame + 1) % set.walk.length;

    if (x > viewCols + 2) {
      // 右端まで歩ききったら、少し間を置いてから左からまた歩いてくる
      x = -set.cols;
      frame = 0;
      resting = REST_FRAMES;
      plan();
    }
  }

  function layout() {
    measure();
    drawGround();
    if (x > viewCols + 2) x = -set.cols;
    plan();
    render();
  }

  let last = 0;
  function loop(now) {
    if (now - last >= 1000 / FPS) {
      last = now;
      advance();
      render();
    }
    requestAnimationFrame(loop);
  }

  function pickSet() {
    const next = narrow.matches ? data.narrow : data.wide;
    if (next === set) return;
    set = next;
    frame = 0;
    scene = "walk";
    x = -set.cols;
  }

  layout();

  // ?stage=scene:frame:cells で任意のコマを静止表示できる（表示確認用）
  const seek = new URLSearchParams(location.search).get("stage");
  if (seek) {
    const [name, index, cells] = seek.split(":");
    if (set[name]) {
      scene = name;
      frame = Math.min(Math.max(parseInt(index, 10) || 0, 0), set[name].length - 1);
      x = Number.isFinite(parseFloat(cells)) ? parseFloat(cells) : Math.round(viewCols * 0.3);
    }
    render();
    return;
  }

  if (still.matches) {
    // 動きを抑える設定では、手を上げた1コマだけを静止表示する
    scene = "wave";
    frame = 3;
    x = Math.round((viewCols - set.cols) / 2);
    render();
  } else {
    requestAnimationFrame(loop);
  }

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      pickSet();
      layout();
    }, 150);
  });
})();
