#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""grid_ncc 的常数画面契约：不依赖素材，毫秒级。

用法
    python tools/test_grid_ncc.py

为什么单测：NCC 在两侧都是常数时没有定义。旧实现硬返回 1.0，结果「整幅切到
纯黑/纯白/纯色卡」被当成同一张画面——jump 的 ncc<0.55 过不了，代表帧去重也会
把纯色帧删掉。这里把三种边界钉死：纯色 vs 有结构、不同纯色、同一纯色。
"""
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from gif_digest import grid_ncc, pair_ncc  # noqa: E402

FAILED = []


def check(name, got, want, tol=1e-6):
    if abs(float(got) - float(want)) > tol:
        FAILED.append("%s：期望 %.3f，实得 %.3f" % (name, want, got))


def test_solid_vs_solid_same():
    """两张同一纯色：同一张画面，1.0（代表帧去重还要靠它）。"""
    a = np.full((36, 64), 77.0, dtype=np.float32)
    check("同色纯色", grid_ncc(a, a.copy()), 1.0)


def test_solid_vs_solid_different():
    """黑 vs 白：都是常数，但不是同一张。"""
    black = np.zeros((36, 64), dtype=np.float32)
    white = np.full((36, 64), 255.0, dtype=np.float32)
    check("黑 vs 白", grid_ncc(black, white), 0.0)


def test_solid_vs_random():
    """纯色 vs 有结构：不能算相关。"""
    solid = np.zeros((36, 64), dtype=np.float32)
    rng = np.random.RandomState(0)
    noise = (rng.rand(36, 64) * 255).astype(np.float32)
    check("纯黑 vs 随机", grid_ncc(solid, noise), 0.0)
    check("随机 vs 纯黑", grid_ncc(noise, solid), 0.0)


def test_solid_vs_random_same_mean():
    """均值相同的纯色 vs 有结构：仍要判不同（只看均值不够）。"""
    rng = np.random.RandomState(1)
    noise = (rng.rand(36, 64) * 255).astype(np.float32)
    noise = noise - noise.mean() + 128.0
    solid = np.full((36, 64), 128.0, dtype=np.float32)
    check("同均值纯色 vs 结构", grid_ncc(solid, noise), 0.0)


def test_normal_still_high():
    """有结构且相同：仍走原来的 NCC 路径，接近 1.0。"""
    rng = np.random.RandomState(2)
    img = (rng.rand(36, 64) * 255).astype(np.float32)
    check("同图", grid_ncc(img, img.copy()), 1.0, tol=1e-4)


def test_float32_residual_constant():
    """通道均值带 float32 残差的纯色，也不能被当成有结构的两张图。"""
    a = np.full((36, 64), 94.666664, dtype=np.float32)
    b = np.full((36, 64), 94.666672, dtype=np.float32)
    check("残差常数同值应 0", grid_ncc(a, a.copy()), 1.0)
    check("残差常数不同值", grid_ncc(a, b), 0.0)


def _solid(rgb):
    return np.tile(np.array(rgb, dtype=np.float32), (36, 64, 1))


def test_pair_ncc_equal_luma_colors():
    """等通道均值的纯色（红/绿/蓝 = 85）必须判不同，并标 flat_diff。"""
    red, green, blue = _solid((255, 0, 0)), _solid((0, 255, 0)), _solid((0, 0, 255))
    for name, (a, b) in {"红 vs 绿": (red, green), "红 vs 蓝": (red, blue),
                         "绿 vs 蓝": (green, blue)}.items():
        ncc, flat_diff = pair_ncc(a, b)
        check(name + " 的 ncc", ncc, 0.0)
        check_true(name + " 应标 flat_diff", flat_diff)


def test_pair_ncc_float_residual_colors():
    """通道均值不是 float32 精确值的两种纯色，也要判不同。"""
    ncc, flat_diff = pair_ncc(_solid((213, 57, 14)), _solid((63, 254, 3)))
    check("橙 vs 绿 的 ncc", ncc, 0.0)
    check_true("橙 vs 绿 应标 flat_diff", flat_diff)


def test_pair_ncc_same_solid():
    """同一纯色仍是同一张画面（代表帧去重还要靠它）。"""
    ncc, flat_diff = pair_ncc(_solid((123, 45, 6)), _solid((123, 45, 6)))
    check("同色纯色", ncc, 1.0)
    check_true("同色不应标 flat_diff", not flat_diff)


def test_pair_ncc_solid_vs_structured():
    """纯色 vs 有结构：判不同，但不标 flat_diff（交给普通尖峰门）。"""
    rng = np.random.RandomState(3)
    noise = (rng.rand(36, 64, 3) * 255).astype(np.float32)
    ncc, flat_diff = pair_ncc(_solid((0, 0, 0)), noise)
    check("纯黑 vs 随机", ncc, 0.0)
    check_true("纯黑 vs 随机 不应标 flat_diff", not flat_diff)


def check_true(name, cond):
    if not cond:
        FAILED.append(name)


def main():
    for fn in (test_solid_vs_solid_same, test_solid_vs_solid_different,
               test_solid_vs_random, test_solid_vs_random_same_mean,
               test_normal_still_high, test_float32_residual_constant,
               test_pair_ncc_equal_luma_colors, test_pair_ncc_float_residual_colors,
               test_pair_ncc_same_solid, test_pair_ncc_solid_vs_structured):
        fn()
    if FAILED:
        print("FAIL %d 条：" % len(FAILED))
        for f in FAILED:
            print("  - " + f)
        return 1
    print("PASS 10 组检查（同色纯色 / 黑白纯色 / 纯色 vs 结构 / 同均值纯色 vs 结构 /"
          " 普通同图 / float32 残差常数 / 等亮度纯色 / 残差纯色 / 同色 pair / 纯色 vs 结构 pair）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
