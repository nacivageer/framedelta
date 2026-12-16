#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""渐变事件（fade_events）的契约单测：合成帧，不需要素材，秒级。

用法
    python tools/test_fades.py

为什么单测：这条判据全部建立在「段的两侧都有静段」这类时间结构上，用 3 段真素材只能
看到它「碰巧对不对」；边界（最短静段、段长上下限、jump 抑制、闪白不算、>5s 开关）必须
在合成数据上钉死，否则下次调阈值会悄悄改掉语义。
"""
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from gif_digest import TH, _merge_fades, analyse, fade_events  # noqa: E402

FAILED = []
DT = 100.0


def check_true(name, cond, detail=""):
    if not cond:
        FAILED.append("%s%s" % (name, ("：" + detail) if detail else ""))


def ramp(v0, v1, steps):
    return [v0 + (v1 - v0) * i / max(1, steps - 1) for i in range(steps)]


def build(kinds, values):
    n = len(values)
    if len(kinds) != n - 1:
        raise SystemExit("合成数据不一致：%d 帧需要 %d 对，给了 %d" % (n, n - 1, len(kinds)))
    frames = np.zeros((n, 8, 8, 3), dtype=np.uint8)
    for i, v in enumerate(values):
        frames[i] = int(round(v))
    pairs = [{"frame": i + 1, "kind": kinds[i],
              "changed_frac": abs(values[i + 1] - values[i]) / 255.0,
              "motion": {"dx": 0.0, "dy": 0.0, "scale": 1.0}} for i in range(n - 1)]
    times = np.array([i * DT for i in range(n)], dtype=np.float64)
    return pairs, frames, list(range(n)), times, n * DT


def case_gradient(still_before=60, still_after=40):
    """长静段 + 5 对渐变 + 长静段（总长 >5s，判据才启用）。"""
    values = [10] * still_before + ramp(10, 200, 6) + [200] * still_after
    kinds = ["still"] * still_before + ["subtle"] * 5 + ["still"] * still_after
    return build(kinds, values)


def test_gradual_found():
    """静 → 渐变 → 静：应报一次 gradual，时间落在渐变段中点。"""
    pairs, frames, idx, times, total = case_gradient()
    ev = fade_events(pairs, frames, idx, times, total)
    check_true("渐变没被检出：%r" % ev, len(ev) == 1, "%r" % ev)
    if len(ev) == 1:
        check_true("mode 不是 gradual：%r" % ev[0]["mode"], ev[0]["mode"] == "gradual")
        mid = (60 * DT + 65 * DT) / 2.0
        check_true("时间偏离渐变段中点：%r（期望 ≈%.0f）" % (ev[0]["mid_ms"], mid),
                   abs(ev[0]["mid_ms"] - mid) <= 300, "%r" % ev[0]["mid_ms"])


def test_quiet_too_short():
    """一侧静段不足 250ms：不报（「运动里的溶解」默认就是这一类）。"""
    values = [10] * 2 + ramp(10, 200, 6) + [200] * 98
    kinds = ["still"] * 2 + ["subtle"] * 5 + ["still"] * 98
    pairs, frames, idx, times, total = build(kinds, values)
    ev = fade_events(pairs, frames, idx, times, total)
    check_true("静段不足却报了：%r" % ev, not ev, "%r" % ev)


def test_jump_inside_suppressed():
    """段里有硬切：不报（jumps/transitions 已经说过一次）。"""
    values = [10] * 60 + ramp(10, 200, 6) + [200] * 40
    kinds = ["still"] * 60 + ["subtle", "jump", "subtle", "subtle", "subtle"] + ["still"] * 40
    pairs, frames, idx, times, total = build(kinds, values)
    ev = fade_events(pairs, frames, idx, times, total)
    check_true("段内有 jump 却报了：%r" % ev, not ev, "%r" % ev)


def test_too_long_segment():
    """段长超过 1200ms：不报（那是持续运动，不是一次过渡）。"""
    values = [10] * 40 + ramp(10, 200, 30) + [200] * 30
    kinds = ["still"] * 40 + ["subtle"] * 29 + ["still"] * 30
    pairs, frames, idx, times, total = build(kinds, values)
    ev = fade_events(pairs, frames, idx, times, total)
    check_true("超长段却报了：%r" % ev, not ev, "%r" % ev)


def test_blank_tail():
    """片尾塌陷到白：应报一次 blank；渐变段必须经 fade_events 内部的合并并掉。

    只断言「有 blank」不够：把 `merged = _merge_fades(events, th)` 改成 `list(events)`，
    会同时留下 gradual + blank 两条，之前仍然全绿（2026-12-10 交叉审计 #5）。
    """
    values = [60] * 98 + ramp(60, 255, 4) + [255] * 50
    kinds = ["still"] * 98 + ["motion"] * 3 + ["still"] * 50
    pairs, frames, idx, times, total = build(kinds, values)
    ev = fade_events(pairs, frames, idx, times, total)
    check_true("白场塌陷没合并成一条：%r" % ev,
               len(ev) == 1 and ev[0]["mode"] == "blank", "%r" % ev)


def test_flash_not_blank():
    """闪白（亮两帧就回来）不算状态切换。"""
    values = [60] * 100 + [255] * 2 + [60] * 30
    kinds = ["still"] * 100 + ["jump", "jump"] + ["still"] * 29
    pairs, frames, idx, times, total = build(kinds, values)
    ev = [e for e in fade_events(pairs, frames, idx, times, total) if e["mode"] == "blank"]
    check_true("闪白被当成塌陷：%r" % ev, not ev, "%r" % ev)


def test_tail_blank_needs_full_persist_window():
    """片尾白场不能靠 min(nf,...) 截断后的短窗口冒充「维持了」；要有完整的 persist+1 帧。

    DT=100ms，persist=ceil(120/100)=2 → 至少 3 帧极端亮度（跨 200ms）才算数。
    非 jump 的 motion 转移被合成出来，只测持续时间这一道闸。
    """
    for label, white_tail in (("1", 1), ("2", 2)):
        values = [60] * (60 - white_tail) + [255] * white_tail
        kinds = ["motion" if values[i + 1] != values[i] else "still" for i in range(59)]
        pairs, frames, idx, times, total = build(kinds, values)
        ev = [e for e in fade_events(pairs, frames, idx, times, total) if e["mode"] == "blank"]
        check_true("片尾 %s 帧白被当成 blank：%r" % (label, ev), not ev, "%r" % ev)

    # 恰好 3 帧白：现有一帧变化 + 后续 2 帧都 extreme，过线。
    values = [60] * 57 + [255] * 3
    kinds = ["motion" if values[i + 1] != values[i] else "still" for i in range(59)]
    pairs, frames, idx, times, total = build(kinds, values)
    ev = [e for e in fade_events(pairs, frames, idx, times, total) if e["mode"] == "blank"]
    check_true("片尾 3 帧白（完整 persist 窗口）没有报 blank：%r" % ev,
               len(ev) == 1, "%r" % ev)

    # 黑场对称：片尾两帧黑同样不算；三帧黑过线。
    for label, black_tail, want in (("2", 2, False), ("3", 3, True)):
        values = [180] * (60 - black_tail) + [0] * black_tail
        kinds = ["motion" if values[i + 1] != values[i] else "still" for i in range(59)]
        pairs, frames, idx, times, total = build(kinds, values)
        ev = [e for e in fade_events(pairs, frames, idx, times, total) if e["mode"] == "blank"]
        check_true("片尾 %s 帧黑的 blank 结果不符：%r" % (label, ev),
                   (len(ev) == 1) == want, "%r" % ev)

    # 中段短暂白（2 帧、非 jump）仍被完整后续窗口挡掉，不是靠 jump 分类才不报。
    values = [60] * 30 + [255] * 2 + [60] * 28
    kinds = ["motion" if values[i + 1] != values[i] else "still" for i in range(59)]
    pairs, frames, idx, times, total = build(kinds, values)
    ev = [e for e in fade_events(pairs, frames, idx, times, total) if e["mode"] == "blank"]
    check_true("中段 2 帧白（非 jump）被当成 blank：%r" % ev, not ev, "%r" % ev)


def test_short_input_off():
    """≤5s 的输入一律不启用（短素材的 9/9 基线靠这条不变）。"""
    pairs, frames, idx, times, _ = case_gradient()
    ev = fade_events(pairs, frames, idx, times, 3000.0)
    check_true("≤5s 还报事件：%r" % ev, not ev, "%r" % ev)


def test_skip_spans():
    """和 drift 重叠的不重复报。"""
    pairs, frames, idx, times, total = case_gradient()
    ev = fade_events(pairs, frames, idx, times, total, skip_spans=[(58, 66)])
    check_true("与 drift 重叠却重复报：%r" % ev, not ev, "%r" % ev)


def test_merge_fields_consistent():
    """blank 覆盖 gradual 时，区间/时长/中点必须一起重算，不能只改 start_ms。"""
    gradual = {"mode": "gradual", "start_frame": 10, "end_frame": 20,
               "start_ms": 1000.0, "end_ms": 1200.0, "mid_ms": 1100.0,
               "duration_ms": 200.0, "changed_frac": 0.4, "pairs": 5,
               "luma_a": 100.0, "luma_b": 180.0, "max_pair_frac": 0.3, "jump_inside": 0}
    blank = {"mode": "blank", "start_frame": 12, "end_frame": 25,
             "start_ms": 1050.0, "end_ms": 1300.0, "mid_ms": 1175.0,
             "duration_ms": 250.0, "changed_frac": 0.6, "pairs": 4,
             "luma_a": 90.0, "luma_b": 240.0, "max_pair_frac": 0.5, "jump_inside": 0}
    out = _merge_fades([gradual, blank], TH)
    check_true("合并后不是一条：%r" % out, len(out) == 1, "%r" % out)
    if len(out) != 1:
        return
    ev = out[0]
    check_true("合并后 mode 不是 blank：%r" % ev["mode"], ev["mode"] == "blank")
    check_true("start_frame 没取两段更早的：%r" % ev["start_frame"], ev["start_frame"] == 10)
    check_true("end_frame 没取两段更晚的：%r" % ev["end_frame"], ev["end_frame"] == 25)
    check_true("start_ms 没取两段更早的：%r" % ev["start_ms"], ev["start_ms"] == 1000.0)
    check_true("end_ms 没取两段更晚的：%r" % ev["end_ms"], ev["end_ms"] == 1300.0)
    check_true("duration_ms 与区间不一致：%r" % ev["duration_ms"],
               ev["duration_ms"] == ev["end_ms"] - ev["start_ms"])
    check_true("mid_ms 没按新区间重算：%r" % ev["mid_ms"],
               ev["mid_ms"] == (ev["start_ms"] + ev["end_ms"]) / 2.0)
    check_true("luma_a 没取更早那段：%r" % ev["luma_a"], ev["luma_a"] == 100.0)
    check_true("luma_b 没取更晚那段：%r" % ev["luma_b"], ev["luma_b"] == 240.0)


def test_merge_blank_before_gradual():
    """blank 在前、gradual 在后：也要并成一段，且区间扩展（顺序不对称回归）。"""
    blank = {"mode": "blank", "start_frame": 10, "end_frame": 18,
             "start_ms": 500.0, "end_ms": 900.0, "mid_ms": 700.0,
             "duration_ms": 400.0, "changed_frac": 0.8, "pairs": 8,
             "luma_a": 60.0, "luma_b": 250.0, "max_pair_frac": 0.4, "jump_inside": 0}
    gradual = {"mode": "gradual", "start_frame": 12, "end_frame": 22,
               "start_ms": 600.0, "end_ms": 1100.0, "mid_ms": 850.0,
               "duration_ms": 500.0, "changed_frac": 0.5, "pairs": 10,
               "luma_a": 80.0, "luma_b": 240.0, "max_pair_frac": 0.3, "jump_inside": 0}
    out = _merge_fades([blank, gradual], TH)
    check_true("blank 在前没合并：%r" % out, len(out) == 1, "%r" % out)
    if len(out) != 1:
        return
    ev = out[0]
    check_true("合并后 mode 不是 blank：%r" % ev["mode"], ev["mode"] == "blank")
    check_true("区间没扩到 gradual 的末尾：%r" % ev["end_ms"], ev["end_ms"] == 1100.0)
    check_true("start_ms 不是 blank 的起点：%r" % ev["start_ms"], ev["start_ms"] == 500.0)


def _analyse_frames(frames, dt=100.0):
    n = len(frames)
    durs = [dt] * n
    idx = list(range(n))
    return analyse(frames, durs, idx), durs


def test_pure_color_fade_not_jump_chain():
    """纯色画面快速淡出：不能拆成一串 jump，要报一次 fade（#8 回归）。"""
    n = 120
    frames = np.zeros((n, 8, 8, 3), dtype=np.uint8)
    frames[:60] = np.array((60, 60, 60), dtype=np.uint8)
    ramp_vals = np.linspace(60, 243, 8).round().astype(np.uint8)
    frames[60:68] = ramp_vals[:, None, None, None]
    frames[68:] = np.array((243, 243, 243), dtype=np.uint8)
    ana, durs = _analyse_frames(frames)
    kinds = [p["kind"] for p in ana["pairs"]]
    check_true("纯色快速淡出仍出现 jump（%d 个）" % kinds.count("jump"),
               "jump" not in kinds, "%r" % kinds)
    ev = fade_events(ana["pairs"], frames, list(range(n)), ana["times"], sum(durs))
    check_true("纯色快速淡出没报 fade：%r" % ev, bool(ev), "%r" % ev)


def test_pure_color_cut_reported_as_jump():
    """两张不同纯色之间的单次硬切仍要报 jump（#1 的能力不能丢）。"""
    n = 80
    frames = np.zeros((n, 8, 8, 3), dtype=np.uint8)
    frames[:40] = np.array((255, 0, 0), dtype=np.uint8)
    frames[40:] = np.array((0, 255, 0), dtype=np.uint8)
    ana, _ = _analyse_frames(frames)
    jumps = [p for p in ana["pairs"] if p["kind"] == "jump"]
    check_true("纯色硬切没被报成 jump：%r" % [(p["frame"], p["ncc"]) for p in jumps],
               len(jumps) == 1 and jumps[0]["frame"] == 40,
               "%r" % [(p["frame"], p["kind"], p["ncc"]) for p in ana["pairs"]])


def main():
    for fn in (test_gradual_found, test_quiet_too_short, test_jump_inside_suppressed,
               test_too_long_segment, test_blank_tail, test_flash_not_blank,
               test_tail_blank_needs_full_persist_window,
               test_short_input_off, test_skip_spans, test_merge_fields_consistent,
               test_merge_blank_before_gradual, test_pure_color_fade_not_jump_chain,
               test_pure_color_cut_reported_as_jump):
        fn()
    if FAILED:
        print("FAIL %d 条：" % len(FAILED))
        for f in FAILED:
            print("  - " + f)
        return 1
    print("PASS 13 组检查（渐变检出 / 短静段不报 / jump 抑制 / 超长段不报 / 白场塌陷"
          " / 闪白不算 / 片尾短白黑不冒充持续 / ≤5s 关闭 / 与 drift 去重 / 合并字段自洽 / blank 在前合并"
          " / 纯色快速淡出不拆 jump / 纯色硬切仍报 jump）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
