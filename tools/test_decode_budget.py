#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""解码内存预算的契约单测：视频、GIF、帧目录、单图共用同一个上限。

用法：
    python tools/test_decode_budget.py

为什么单独测：2026-12-16 审计发现 2.5 GiB / DSH_FRAMEDELTA_MAX_BYTES 只拦视频；
GIF 全帧、目录多图、单张巨图都能绕过。这里用合成小图把边界钉死，不需要大文件。
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
TOOL = ROOT / "gif_digest.py"
sys.path.insert(0, str(ROOT))
import gif_digest as g  # noqa: E402

FAILED = []


def check(name, cond, detail=""):
    if not cond:
        FAILED.append("%s%s" % (name, ("：" + detail) if detail else ""))


def make_gif(path: Path, frames=2, w=16, h=16):
    colors = [(20, 40, 60), (200, 120, 30), (10, 220, 90), (230, 230, 230)]
    imgs = [Image.new("RGB", (w, h), colors[i % len(colors)]) for i in range(frames)]
    imgs[0].save(path, save_all=True, append_images=imgs[1:], duration=80, loop=0)


def make_png(path: Path, w=16, h=16, color=(40, 80, 120)):
    Image.new("RGB", (w, h), color).save(path)


def env_with_limit(limit):
    return {"DSH_FRAMEDELTA_MAX_BYTES": str(limit)}


def expect_system_exit(fn, pattern_parts):
    try:
        fn()
    except SystemExit as error:
        text = str(error)
        for part in pattern_parts:
            check("错误信息缺 %r" % part, part in text, text[:300])
        return text
    check("超限仍成功返回（应 SystemExit）", False)
    return ""


def test_limit_parsing_and_video_contract():
    check("未设上限默认 2.5 GiB", g.decode_byte_limit({}) == int(2.5 * 1024 ** 3))
    check("0 关闭上限", g.decode_byte_limit(env_with_limit(0)) == 0)
    check("负数关闭上限", g.decode_byte_limit(env_with_limit(-5)) == 0)
    check("非法值退回默认", g.decode_byte_limit(env_with_limit("abc")) == g.DEFAULT_MAX_DECODE_BYTES)

    info = {"frames": 10, "width": 100, "height": 100}
    est = g.estimate_decode_bytes(info)
    check("视频估算仍是 n*w*h*3*2", est == 600000, str(est))
    check("视频在上限内返回估算", g.check_decode_budget(info, Path("x.mp4"), env_with_limit(est)) == est)
    expect_system_exit(
        lambda: g.check_decode_budget(info, Path("x.mp4"), env_with_limit(est - 1)),
        ["视频太大", "超过上限", "max-frames", "DSH_FRAMEDELTA_MAX_BYTES"],
    )


def test_gif_budget(tmp: Path):
    gif = tmp / "tiny.gif"
    make_gif(gif, frames=2, w=16, h=16)
    est = 2 * 16 * 16 * 3 * 2
    with Image.open(gif) as im:
        check("合成 GIF 有 2 帧", getattr(im, "n_frames", 1) == 2)
        check("合成 GIF 尺寸 16x16", im.size == (16, 16))

    text = expect_system_exit(
        lambda: g.load_gif(gif, env=env_with_limit(est - 1)),
        ["太大", "超过上限", "max-frames", "DSH_FRAMEDELTA_MAX_BYTES"],
    )
    check("GIF 错误写出估算字节", str(est) in text or "3 KB" in text, text[:200])
    frames, durs, loop = g.load_gif(gif, env=env_with_limit(est))
    check("GIF 边界值放行", len(frames) == 2 and len(durs) == 2)
    frames, _, _ = g.load_gif(gif, env=env_with_limit(0))
    check("GIF 上限 0 关闭预算", len(frames) == 2)


def test_directory_budget(tmp: Path):
    uniform = tmp / "uniform"
    uniform.mkdir()
    for i in range(2):
        make_png(uniform / f"f{i:02d}.png", 16, 16, (i * 80, 20, 40))
    est_uniform = 2 * 16 * 16 * 3 * 2
    expect_system_exit(
        lambda: g.load_dir(uniform, None, env=env_with_limit(est_uniform - 1)),
        ["太大", "超过上限", "max-frames"],
    )
    frames, durs, loop = g.load_dir(uniform, None, env=env_with_limit(est_uniform))
    check("目录边界值放行", len(frames) == 2 and frames[0].shape == (16, 16, 3) and len(durs) == 2)

    mixed = tmp / "mixed"
    mixed.mkdir()
    make_png(mixed / "a.png", 8, 8, (10, 20, 30))
    make_png(mixed / "b.png", 64, 64, (200, 180, 160))
    # 目标尺寸是第一张的 8x8；第二张原图 64x64 在 convert 阶段临时占用的峰值也算进预算。
    target = 8 * 8 * 3
    est_mixed = (max(target, 8 * 8 * 3) + max(target, 64 * 64 * 3)) * 2
    check("混尺寸目录估算包含大原图峰值", est_mixed == 24960, str(est_mixed))
    expect_system_exit(
        lambda: g.load_dir(mixed, None, env=env_with_limit(est_mixed - 1)),
        ["太大", "超过上限"],
    )
    # 用旧口径 2*n*target=768 会在 low=1000 时放行，这里必须被混尺寸峰值挡住。
    expect_system_exit(
        lambda: g.load_dir(mixed, None, env=env_with_limit(1000)),
        ["太大", "超过上限"],
    )
    frames, _, _ = g.load_dir(mixed, None, env=env_with_limit(est_mixed))
    check("混尺寸目录放行且统一到第一张尺寸", len(frames) == 2 and frames[1].shape == (8, 8, 3))


def test_single_image_budget(tmp: Path):
    png = tmp / "one.png"
    make_png(png, 16, 16)
    est = 16 * 16 * 3 * 2
    expect_system_exit(
        lambda: g._pil_frames(png, env=env_with_limit(est - 1)),
        ["太大", "超过上限", "max-frames"],
    )
    frames, durs, loop = g._pil_frames(png, env=env_with_limit(est))
    check("单图边界值放行", len(frames) == 1 and frames[0].shape == (16, 16, 3))
    frames, _, _ = g._pil_frames(png, env=env_with_limit(0))
    check("单图上限 0 关闭预算", len(frames) == 1)


def test_cli_rejects_before_artifacts(tmp: Path):
    gif = tmp / "cli.gif"
    make_gif(gif, frames=2, w=16, h=16)
    png = tmp / "cli.png"
    make_png(png, 16, 16)
    folder = tmp / "cli-dir"
    folder.mkdir()
    make_png(folder / "f00.png", 16, 16)

    env = os.environ.copy()
    env["DSH_FRAMEDELTA_MAX_BYTES"] = "1"
    for label, source in (("gif", gif), ("dir", folder), ("png", png)):
        out = tmp / ("out-" + label)
        p = subprocess.run(
            [sys.executable, str(TOOL), str(source), "--out", str(out), "--quiet"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", env=env,
        )
        check("CLI %s 超限非零退出" % label, p.returncode != 0, "rc=%s" % p.returncode)
        check("CLI %s 错误含上限提示" % label,
              "超过上限" in p.stderr and "max-frames" in p.stderr, p.stderr[-400:])
        check("CLI %s 超限不写 meta.json" % label, not (out / "meta.json").exists())
        check("CLI %s 超限不写 digest.json" % label, not (out / "digest.json").exists())

    # 正常小图在默认上限下照常产出；预算修复不能误伤正常输入。
    out = tmp / "out-ok"
    env_ok = os.environ.copy()
    env_ok.pop("DSH_FRAMEDELTA_MAX_BYTES", None)
    p = subprocess.run(
        [sys.executable, str(TOOL), str(gif), "--out", str(out), "--quiet"],
        capture_output=True, text=True, encoding="utf-8", errors="replace", env=env_ok,
    )
    check("CLI 正常 GIF exit 0", p.returncode == 0, p.stderr[-400:])
    check("CLI 正常 GIF 产出 meta.json / digest.json", (out / "meta.json").exists() and (out / "digest.json").exists())
    if (out / "meta.json").exists():
        meta = json.loads((out / "meta.json").read_text(encoding="utf-8"))
        check("正常 GIF meta.estimated_decode_bytes 口径不变",
              meta.get("estimated_decode_bytes") == 2 * 16 * 16 * 3 * 2,
              str(meta.get("estimated_decode_bytes")))


def main():
    with tempfile.TemporaryDirectory(prefix="fd-budget-") as tmpdir:
        tmp = Path(tmpdir)
        test_limit_parsing_and_video_contract()
        test_gif_budget(tmp)
        test_directory_budget(tmp)
        test_single_image_budget(tmp)
        test_cli_rejects_before_artifacts(tmp)
    if FAILED:
        print("FAIL %d 条：" % len(FAILED))
        for item in FAILED:
            print("  - " + item)
        return 1
    print("PASS 5 组检查（上限解析与视频口径 / GIF 边界 / 帧目录含混尺寸 / 单图边界 / CLI 超限无产物）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
