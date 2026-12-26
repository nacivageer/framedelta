# dsh-framedelta

把一段连续帧压成「一段可读的变化描述 + 一张读得懂的图」，作为宿主工具 `framedelta` 提供。

- 输入：GIF / mp4 / 帧序列目录（≤30 秒；长素材先用 `maxFrames` / `fps` 稀释）
- 输出：**一张拼图**（网格里是抽出来的帧，被选中的几格描边；每格标 `帧号  时间  Δ%`）
  + 一条文本时间线（jump / swap / drift / fade、代表帧与位移）+ 产物目录
- 产物目录里另有 `digest.json`、`annotated.png`（运动箭头）、`kymograph.png`、`flow.csv`、`meta.json`

它**不判断内容在讲什么**，只报「变化发生在哪、多大、几次」。语义留给读图的人。

## 装

在 Harness 里用 Plugin Manager 装这个包（`install_bundle`，target 指向本目录）。
本地目录安装是 `link:`，所以改完 `index.js` 重载插件即生效，不用重装。

宿主声明：`engines.dsh = >=0.2.2-rc.1 <0.4.0-0 || 0.4.0-alpha.2 || ^0.4.0-rc.1`、`engines.node = >=20`。

## 更新记录

### 0.1.0-alpha.9

`engines.dsh` 追加 `^0.4.0-rc.1`，接受 DSH 0.4.0-rc.1 起的 0.4.x；分析算法和运行依赖不变。

2026-12-27 在 DSH `0.4.0-rc.1` 真实会话中验证：运行时显示插件行 `active`、无版本豁免；MP4 与帧序列目录各用一个新建的 `out` 目录实测，均返回标注图与文字时间线；以相同参数再次分析 MP4 时命中缓存，返回的图片与首次一致。

### 0.1.0-alpha.8

保留原有兼容范围，在 DSH 0.4 系列中仅新增对 `0.4.0-alpha.2` 的支持。分析算法和运行依赖不变。

2026-12-26 在 DSH `0.4.0-alpha.2` 真实会话中验证：MP4 和帧序列目录均返回标注图与文字时间线；以相同参数再次分析 MP4 时命中缓存，返回的图片与首次一致。此前已在 `0.2.2-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4` 和 `0.3.0-rc.5` 上验证过插件调用。

## 运行前提

- Python 3.10+，带 **numpy + Pillow**。顺序：`config.python` → `DSH_FRAMEDELTA_PYTHON`
  → `DSH_PYTHON` → `~/.dsh/dsh-runtimes/*/dependencies/python/python.exe`
  → PATH 上的 `python` / `py`。探测标准是真能 `import numpy, PIL`。
- 读 mp4 需要 PATH 上有 **ffmpeg / ffprobe**（GIF 与帧目录不需要）。
- 所有输入共用解码内存上限 `DSH_FRAMEDELTA_MAX_BYTES`（默认 2.5 GiB）；超限会在分配完整帧数组前报错，`maxFrames` / `fps` 不降低解码内存。

## 参数

| 参数 | 说明 |
|---|---|
| `input` | 必填。GIF / mp4 / 帧序列目录 |
| `key` | 代表帧张数 1–16；不传按时长自适应（≤8s 4 张，每超 4s +1，上限 8） |
| `fps` | 分析前重采样（30fps 素材用 10 可省约 2/3 时间） |
| `maxFrames` | 最多分析多少帧（长素材最省的一刀） |
| `out` | 产物目录；不传则落到 `%TEMP%\framedelta\<名字>-<hash>` |

缓存身份是**文件系统元数据级**的：默认目录按输入路径 + size + mtime（目录输入取每个直接子文件的 `名字|大小|mtime`）、参数和脚本指纹生成；显式传 `out` 时按「`digest.json` 比输入新」判断，并核对输入指纹、参数、脚本指纹和 digest 内容哈希。
因此普通编辑 / `touch` 会重跑；但若替换后的内容与旧内容 **size 和 mtime 都完全相同**（覆盖后还原时间戳、某些同步 / 解包工具），指纹不会变化，可能复用旧产物。要强制重跑，换一个 `out` 或更新输入 mtime；需要内容级保证时请使用新的 `out`。

## 改 Python 侧代码时

插件包里那份 `py/gif_digest.py` 是**副本**，源文件在仓库根目录。改完源文件跑：

```
python tools/sync_plugin.py          # 同步
python tools/sync_plugin.py --check  # 只校验（不一致退出码 1）
```

## 已知限制

- >30 秒 / 30fps 的长视频按当前设计会失效；先 `maxFrames` 稀释。
- `jump` 是量出来的尖峰，**不是**「切成镜头」的结论：快速运镜也会尖峰。反过来，深色同模板换页、
  整幅压暗这类变化对现有判据近乎隐形。
- 图上 `Δarea` 是「相对上一帧」，所以「离上一张代表帧很远、但自己处在安静时刻」的格子会标成
  0%——别据此判断「没变化」。
