# framedelta

短片段**变化测量**：把一段连续帧压成「一段可读的变化描述 + 几张读得懂的图」。

它回答「画面在哪一刻变了、变了几次、变了多大面积、位移多少」，
**不**回答「这里切了镜头」——`jump` 是量出来的尖峰，不是剪辑点。

状态：`0.1.0-alpha.9`（预发布）——核心测量可用；溶解识别与长视频支持还没做；密集切换与溶解素材上「次数」不可靠（见「已知限制」）。

## English

framedelta measures **change** in short clips, not cuts.
It reports where the picture jumps, is replaced, drifts or fades, and by how much.
Input: GIF / mp4 / numbered frames (≤30 s). Output: one labelled contact sheet, `digest.json` and a text timeline.
Every number is measured (Δarea, HSV, NCC, displacement); the tool never declares "this is a scene cut".
Python 3.10+, numpy + Pillow; ffmpeg/ffprobe needed for mp4.

## 能做 / 不能做

| 能测 | 不做 / 不保证 |
|---|---|
| 变化发生在哪一刻（源帧号 + 毫秒） | 不宣布「这里切了镜头」：`jump` 是**量出来的尖峰**，快速运镜、遮挡成簇也会尖峰 |
| 变了几次（`counts`，聚簇后的 `transitions` 更接近「几次转场」） | 不识别溶解 / 交叉叠化——现有判据的公共漏报全在这一类 |
| 变了多大面积（`changed_frac`）、位移多少（`resid`） | 不保证深色同模板换页：整页替换可能 0 jump、`Δarea` 只有 1% |
| 分类：突变 / 整幅替换 / 累积漂移 / 淡入淡出 | 不适合长视频（>30 s / 30 fps 按当前设计会失效）与高分辨率全量解码 |
| 一张标注联系表 + 运动箭头 + 时间切片，供读图方复核 | 不判断内容在讲什么 |

## 安装

```
Python 3.10+
python -m pip install -r requirements.txt     # numpy>=1.24, Pillow>=10.1
```

读 mp4 还需要 PATH 上有 `ffmpeg` / `ffprobe`（GIF 与帧序列目录不需要）。
运行前提、插件安装与参数见 [`plugins/dsh-framedelta/README.md`](plugins/dsh-framedelta/README.md)。

## 30 秒上手

```
python gif_digest.py D:\clip.mp4 --out runs\clip
# 先看 runs\clip\annotated.png（代表帧 + 运动箭头），再读 runs\clip\digest.json 的事件

python gif_digest.py D:\frames\ --fps 10 --out runs\dir      # 帧序列目录，30 fps 稀释到 10
python gif_digest.py D:\clip.mp4 --max-frames 90 --out runs\mp4   # 长素材只分析前 90 帧
```

终端会打印一条文本时间线（`jump` / `swap` / `drift` / `fade`、代表帧与位移），产物落在一个目录里：

| 文件 | 内容 |
|---|---|
| `digest.json` | 全部事件（帧号 + 毫秒）、代表帧与选帧理由、`counts`、预算 `budget`、阈值 `TH` |
| `annotated.png` | 代表帧 + 运动箭头，首行写变化面积与位移 |
| `sheet.png` | 网格联系表，每格标 `帧号  时间  Δarea%` |
| `kymograph.png` | 时间切片（一行 = 一帧的横向剖面） |
| `flow.csv` | 逐帧位移 / 缩放序列 |
| `meta.json` | 输入信息：尺寸、帧率、时长、旋转、`key_budget` |

`Δarea` 是**相对上一帧**的像素变化占比：离上一格很远、但自己处在安静时刻的格子会标 0%，
别据此判断「没变化」。

## 作为 Harness 插件用（`framedelta` 工具）

`plugins/dsh-framedelta/` 是一个 Host-only bundle（`dsh-framedelta`），用 Plugin Manager 的 `install_bundle` 指向该目录安装。
宿主声明：`engines.dsh = >=0.2.2-rc.1 <0.4.0-0 || 0.4.0-alpha.2 || ^0.4.0-rc.1`、`engines.node = >=20`。`engines.dsh` 接受 `0.4.0-alpha.2` 及从 `0.4.0-rc.1` 起的 0.4.x；`0.4.0-rc.1` 已实测，实测范围见[插件更新记录](plugins/dsh-framedelta/README.md#更新记录)。

```
framedelta({ input: "D:\\clip.mp4" })          # 一次调用 = 一张拼图 + 文本时间线 + 产物目录
framedelta({ input: "...", maxFrames: 90 })    # 长素材先稀释
```

返回里就带图，不用再 `read_image`；同输入元数据（路径 + size + mtime）与参数命中缓存（第二次是瞬时的）。这是元数据级指纹、不是内容哈希：若覆盖后 size 与 mtime 都没变，不会被发现；要强制重算就换 `out` 或更新输入 mtime，细节见插件 README。
**改完 `gif_digest.py` 要跑 `python tools/sync_plugin.py`**——插件跑的是 `plugins/dsh-framedelta/py/` 下的副本，`--check` 会因漂移报错。

## 已知限制

- **12 段 GIF 例图：`jump` 报 16 处，只有 7 处是逐帧核过的真换场**，9 处是已知误报（横掠镜头、连续走远、爆炸闪光等）。2026-11-09 `python tools/gifcheck.py --refresh` 现算：7/7 真切点命中、已知误报 9、新误报 0、漏 0。成簇的 `jump` 多半是遮挡，`digest.jumps[].occlusion_like` 会标出来——**别把成簇的 `jump` 当剪辑点**；明细在 `eval/gifs/truth.json`。
- **溶解系统性漏报**：交叉叠化与「一直缓慢运动的底片上的淡出」都报不出来，`drift` 要求变化前后安静，溶解不满足。
- **深色同模板换页近乎隐形**：整页替换、整幅压暗时 `jump` 够不到阈值、`Δarea` 也接近 0，别信这两个数字，看图。
- **`--max-frames` 不省解码内存**：它只减少分析的帧数，素材仍是全量解码。所有输入共用解码上限 `DSH_FRAMEDELTA_MAX_BYTES`（默认 2.5 GiB）：视频按 ffprobe 元数据在解码前估算，GIF / 单图按 帧数 × 宽 × 高 × 3 × 2 在加载前检查，帧目录按目标尺寸与单张原图峰值保守估算；超限直接报错、不写产物。
- **评测样本小**：9 段 3 秒 + 3 段 15 秒（挑变化最密的窗口）+ 6 段 15 秒（2026-11-09 加，固定 30% 处取窗、4 段真人）；三批读数 12/13、13/16、11/14 命中，次数一致 5/9、2/3、3/6。事件密集的素材上（15 秒 4 次切换）读者会按代表帧个数反推次数，多报与漏报都可能出现；看命中率与事件 `kind`，别把「次数」当单项指标。
- **次数在密集切换 / 溶解素材上修不动**（2026-11-10 实测）：给产物加披露字段（`key_frames[].gap_prev_s`、`digest.note`）与一次选帧实验（转场中间帧不占格）后，4 段目标素材各读两遍，次数只对 **0–1 / 8**；选帧实验已回退。读者会优先信数值（「jumps=0 → 同一镜头」），而判据不报的变化只能靠图——这是这套设计的已知上限。
- **长片段慢**：452 帧约 30 秒，时间线性增长。

## 技术资料

- [设计、评测与失败实验](docs/design.md)
- [GIF 选帧回归](docs/gif-regression.md)
- [渐变判据与适用边界](docs/fades.md)

这些记录按实验当时的版本描述。当前安装与参数以插件说明为准。

## 开发

```
python tools/test_budget.py && python tools/test_fades.py && python tools/test_resample.py
python tools/test_jump_bg.py && python tools/test_grid_ncc.py
node --test plugins/dsh-framedelta/test/run-cache.test.mjs
python tools/regress.py --quick      # 将测试 GIF 放在 runs/local/gifs/ 下
python tools/calib.py                # 需在 runs/local/ 放置 bili2.mp4、tutorial.mp4 和 draw.mp4
node tools/check-public-docs.mjs     # 公开检查（CI 和发版前）
node --test tools/public-docs.test.mjs
```

公开检查需要完整 Git 仓库。发版前先同步所有分支及标签。检查覆盖工作区、暂存区、本地可达历史中的文本与路径，以及提交信息和标签。浅克隆或读取失败退出 2，发现问题退出 1。日志只给出位置和类别；可用 `git log --all --find-object=<对象完整哈希>` 定位旧文件。二进制附件、远端未拉取的引用和线上发布说明仍需单独复核。

- 代表帧预算：默认按时长自适应（≤8 s 4 张；超过 8 s 每 4 秒 +1，上限 8），实出张数与推法写在 `digest.budget`；`--key N` 可写死。
- 评测真值在 `eval/`，产物目录（`runs/`）不入库。

## 许可证

[MIT](LICENSE) © 2026 72NG
