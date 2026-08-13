#!/usr/bin/env python3
"""image.png のスプライトシートから 0/1 アニメーションフレームを生成して frames.js に書き出す。

使い方:
    uv run tools/build_frames.py          # 要: pillow, numpy

白地に置く前提で、グリフの「濃さ」を階調に使う:
    ' ' = 背景 / '1' = 淡いところ / '0' = 黄色い体 / '8' = 輪郭・目・くちばし
数字は 1 / 0 / 8 の3種類だけ。1フレーム = 改行区切りの文字列。
バンド単位ではなくシーン単位で拡大率とベースラインを固定しているため、
フレーム間でスプライトがガタつかない。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "image.png"
OUT = ROOT / "frames.js"

INK_THRESHOLD = 720      # RGB合計がこれ未満なら「線がある」ピクセル

# 明度 → グリフ。白地では字面が濃い数字ほど暗く見えるので、
# 淡い '1' / 中間の '0' / 最も濃い '8' の3段階に割り当てる。
# しきい値は素材の明度分布に合わせた: 黄色い体≈164 → '1'、
# くちばしや足のオレンジ≈130 → '0'、輪郭や目≈100未満 → '8'。
LEVELS = ((238, " "), (150, "1"), (105, "0"), (0, "8"))
CHAR_ASPECT = 0.6        # 等幅フォント1セルの 横/縦 比 (line-height:1 前提)
HEADROOM = 1             # キャンバス上端の余白(行)


@dataclass(frozen=True)
class Pose:
    """バンド内の1スプライト。scale_y/dy でスカッシュ&ストレッチを合成する。"""

    band: int
    index: int
    scale_y: float = 1.0
    dy: int = 0          # 何行持ち上げるか


def runs(flags: np.ndarray) -> list[tuple[int, int]]:
    """True が連続する区間を [start, end) で返す。"""
    out: list[tuple[int, int]] = []
    start = None
    for i, on in enumerate(flags):
        if on and start is None:
            start = i
        elif not on and start is not None:
            out.append((start, i))
            start = None
    if start is not None:
        out.append((start, len(flags)))
    return out


class Sheet:
    def __init__(self, path: Path) -> None:
        self.image = Image.open(path).convert("RGB")
        ink = np.array(self.image).astype(int).sum(2) < INK_THRESHOLD
        self.ink = ink
        self.bands = runs(ink.any(1))

    def sprites(self, band: int) -> list[tuple[int, int]]:
        y0, y1 = self.bands[band]
        return [(x0, x1) for x0, x1 in runs(self.ink[y0:y1].any(0)) if x1 - x0 > 8]

    def bbox(self, band: int, index: int) -> tuple[int, int, int, int]:
        """スプライト単体のタイトな bbox を画像全体の座標で返す。"""
        y0, y1 = self.bands[band]
        x0, x1 = self.sprites(band)[index]
        rows_with_ink = runs(self.ink[y0:y1, x0:x1].any(1))
        top = y0 + rows_with_ink[0][0]
        bottom = y0 + rows_with_ink[-1][1]
        return x0, top, x1, bottom

    def crop(self, band: int, index: int, top: int, bottom: int) -> Image.Image:
        """隣のスプライトを白で潰し、指定した縦範囲で切り出す。"""
        x0, _, x1, _ = self.bbox(band, index)
        isolated = np.array(self.image).copy()
        isolated[:, :x0] = 255
        isolated[:, x1:] = 255
        return Image.fromarray(isolated.astype("uint8")).crop((x0, top, x1, bottom))


def cell_grid(sheet: Sheet, pose: Pose, body_rows: int, span: tuple[int, int]) -> list[str]:
    """1スプライトを3階調の文字グリッドに変換する。

    span はシーン内の全ポーズを含む縦範囲。これを共通の基準にすることで、
    シーンをまたいでも体の大きさとベースラインが揃う。
    """
    top, bottom = span
    crop = sheet.crop(pose.band, pose.index, top, bottom)

    rows = max(1, round(body_rows * pose.scale_y))
    # 歪ませないため、1セルが覆う縦横のピクセル数を CHAR_ASPECT に合わせる
    px_per_cell_y = (bottom - top) / body_rows
    cols = max(1, round(crop.width / (CHAR_ASPECT * px_per_cell_y)))

    small = np.array(crop.resize((cols, rows), Image.LANCZOS)).astype(int).sum(2) / 3
    return ["".join(glyph(small[r, c]) for c in range(cols)) for r in range(rows)]


def glyph(luminance: float) -> str:
    for level, char in LEVELS:
        if luminance > level:
            return char
    return LEVELS[-1][1]


def anchor_column(grid: list[str], mode: str) -> float:
    """横位置の基準列。

    歩行は脚が前後に振れるので絵全体の中心（"bbox"）で合わせる。
    手を振るほうは腕の上げ下げで絵の幅が変わってしまうので、
    動かない足元（"feet"）で合わせて、その場に立っているように見せる。
    """
    if mode == "feet":
        start = int(len(grid) * 0.88)
        columns = [c for r in range(start, len(grid)) for c, ch in enumerate(grid[r]) if ch != " "]
        if columns:
            return (min(columns) + max(columns)) / 2
    return (len(grid[0]) - 1) / 2


def place(grid: list[str], cols: int, rows: int, dy: int, anchor: str) -> str:
    """共通キャンバスの下端 + dy 行の位置に、基準列をそろえて配置する。"""
    canvas = [[" "] * cols for _ in range(rows)]
    left = round(cols / 2 - anchor_column(grid, anchor))
    top = rows - dy - len(grid)
    for r, line in enumerate(grid):
        y = top + r
        if not 0 <= y < rows:
            continue
        for c, ch in enumerate(line):
            x = left + c
            if ch != " " and 0 <= x < cols:
                canvas[y][x] = ch
    return "\n".join("".join(row).rstrip() for row in canvas)


# 歩行: band3 の8枚をそのまま使う（右向き・完結したサイクル）
WALK = [Pose(3, i) for i in range(8)]

# 手を振る: シート左下(band6)の4枚を使う。6-0/6-3 が手を下ろした正面、
# 6-1 が手を上げたところ（6-2 は反対の手なので、混ぜるとバタバタして見えるため使わない）。
# 上げ→下げを3回くり返して「手を振っている」ように見せる。
WAVE = [
    Pose(6, 0),   # 立ち止まる
    Pose(6, 0),
    Pose(6, 1),   # 上げる
    Pose(6, 1),
    Pose(6, 0),   # 下げる
    Pose(6, 1),
    Pose(6, 1),
    Pose(6, 0),
    Pose(6, 1),
    Pose(6, 1),
    Pose(6, 3),   # 下ろして一息
    Pose(6, 3),
]


def build(sheet: Sheet, body_rows: int) -> dict:
    scenes = {"walk": (WALK, "bbox"), "wave": (WAVE, "feet")}
    grids = {}
    for name, (poses, _) in scenes.items():
        boxes = [sheet.bbox(p.band, p.index) for p in poses]
        span = (min(b[1] for b in boxes), max(b[3] for b in boxes))
        grids[name] = [cell_grid(sheet, p, body_rows, span) for p in poses]

    cols = max(len(g[0]) for gs in grids.values() for g in gs) + 2
    rows = body_rows + HEADROOM

    frames = {
        name: [place(g, cols, rows, p.dy, anchor) for g, p in zip(grids[name], poses)]
        for name, (poses, anchor) in scenes.items()
    }
    return {"cols": cols, "rows": rows, "charAspect": CHAR_ASPECT, **frames}


def main() -> None:
    sheet = Sheet(SRC)
    data = {
        "wide": build(sheet, body_rows=30),    # デスクトップ
        "narrow": build(sheet, body_rows=24),  # モバイル: 手の上下が読める下限あたり
    }
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    OUT.write_text(
        "/* Generated by tools/build_frames.py from image.png — do not edit by hand. */\n"
        f"window.CHICK_FRAMES = {payload};\n",
        encoding="utf-8",
    )

    for key, value in data.items():
        sizes = {k: len(v) for k, v in value.items() if isinstance(v, list)}
        print(f"{key}: {value['cols']}x{value['rows']} scenes={sizes}")
    print(f"wrote {OUT.relative_to(ROOT)} ({OUT.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
