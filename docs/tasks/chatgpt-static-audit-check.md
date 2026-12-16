# ChatGPT 分享静态审计核对（2026-12-16）

状态：可验收（只核对，不改业务代码）
对象：核对 ChatGPT 分享回复里的五条 framedelta 审计发现；判定哪些成立、哪些只是条件成立或表述不准。
归属：`C:\Users\Administrator\Documents\deepseek-harness\framedelta`；session-26d01ba53ca9
下一步：由格决定是否修、修哪几条；本轮未改业务代码。
证据：
  - `git rev-parse --short HEAD` → `b11a0e8`（与分享正文引用的基线一致；工作区另有上一轮确认的 `plugins/dsh-framedelta/package.json` 声明改动及本报告，均未提交）
  - `python tools/sync_plugin.py --check` → exit 0（根目录 `gif_digest.py` 与插件 `py/gif_digest.py` 一致）
  - 以下各节的命令输出与 `文件:行号`
账：无需
更新：2026-12-16 22:50

## 结论总表

| # | 分享里的发现 | 核对结论 | 证据等级 |
|---|---|---|---|
| 1 | GIF / 帧目录缺解码内存预算（P1） | **成立**，硬限制确实只作用于视频 | 源码 + CLI 实跑 |
| 2 | 陈旧锁回收存在竞争窗口（P2） | **成立**，owner/PID 检查没有消除 rmSync 的 check-then-act 窗口 | 源码时序推导，未做双进程强制复现 |
| 3 | 缓存指纹不是内容指纹（P2） | **机制成立**，但触发要求 size 与 mtime 同时不变；README 已写明元数据口径 | 源码 + 最小脚本复现 |
| 4 | 激活超时不能取消注册（P2） | **机制成立且可复现**；但“apply 认为加载失败”表述不准，且触发条件窄 | 真实 `apply()` + 慢模块复现 |
| 5 | 片尾白场持续时间被截断（P3） | **成立**，单帧白尾也报 blank | 真实 `fade_events()` 合成输入复现 |

## 1. P1 解码内存预算：成立

- `gif_digest.py:46-50`：默认硬上限 `2.5 GiB`，环境变量 `DSH_FRAMEDELTA_MAX_BYTES`。
- `gif_digest.py:1749-1757`：`build()` 只在 `is_video` 时调 `check_decode_budget`；GIF、目录、单图 `est_bytes=0`。
- `gif_digest.py:141-176`：GIF 一次把所有帧转 RGB 后存列表；目录逐张读入并保留所有帧；`gif_digest.py:388-390` 的单张图也走同一加载器。
- `gif_digest.py:1778`：`resample_indices(..., max_frames)` 在整批帧已加载后才调用。
- `gif_digest.py:1859-1862`：非视频是解完之后才计算“实际解码字节”写进 `meta.json`，不是事前闸门。
- README 已在 `README.md:79` 写了 `--max-frames` 不省解码内存；但“只有视频受硬上限保护、GIF/目录/单图没有预检”仍是真实现状。

**实跑**（`DSH_FRAMEDELTA_MAX_BYTES=1`，其他不改）：

| 输入 | exit | `meta.json.estimated_decode_bytes` |
|---|---:|---:|
| 帧目录 `runs/_frames_eye` | 0 | 810000 |
| 3 帧 16×16 的合成 GIF | 0 | 4608 |
| 单张 PNG `runs/_frames_eye/f000.png` | 0 | 135000 |
| `runs/_eye6.mp4` | 1 | 无 meta；提示预计 791 KB 超上限 |

即同一个 1 字节上限拦住了 6 帧小视频，却放过了解码量更大的 GIF/目录/单图。**事实成立；P1 的定级取决于是否把输入视为不可信**（本机工具的正常用户输入与来自外部的恶意素材风险不同）。

## 2. P2 陈旧锁回收竞态：成立（静态时序）

- `plugins/dsh-framedelta/run.js:207-239` 是回收循环。`owner.json`/PID 判定在 `:221-226`，`stale` 为真后在 `:230-231` 直接 `rmSync(lockDir, { recursive:true, force:true })`，再 `continue` 重试 `mkdirSync`。
- 从判定 stale 到 `rmSync` 之间没有持有锁标识的复核，也没有“原子地把旧锁摘走”。A、B 同时读到旧持有者已死 → B 先删旧锁、`mkdir` 并写自己的 owner、进入 `fn()`；A 随后恢复执行 `:231` 的 `rmSync`，删的是 B 的新锁目录；A 再 `mkdir` 成功并进入 `fn()`。两者都已在 `withOutLock` 的循环外。
- `run.js:241-264` 的 `ownLock()` 只在心跳/释放时核 owner，不会中止已经进入的 `fn()`。因此“后来者复用/串行”的保证可被破坏：两进程可能同时跑同一 `out`。
- 现有测试 `plugins/dsh-framedelta/test/run-cache.test.mjs:218-242` 只覆盖“单个等待方接管死 PID 的旧锁”，没有两个等待方同时回收旧锁的场景。

**未做双进程强制复现**；结论来自上述源码时序，核心是 `:231` 的路径级递归删除不校验当前 owner。原回复给的 A/B 交错是可行的，而且 owner/PID 校验并不能堵住它。

## 3. P2 缓存指纹不是内容指纹：成立但有前提

- `plugins/dsh-framedelta/run.js:95-123`：文件指纹是 `path|size|Math.round(mtimeMs)`；目录是自身元数据加直接子项的 `name|size|rounded mtime`；没有文件内容哈希。
- `run.js:313-330`：默认缓存目录哈希使用该指纹；`run.js:142-148`、`:502-520`、`:559-560` 显示显式 `out` 的复用同样绑定这个指纹和 digest mtime。
- **实跑**（用真实的 `outDirFor` / `runFramedelta` + 假 runner）：
  - 默认缓存：同路径文件 `AAAA` → `BBBB`（同 size，utimes 还原原 mtime）→ `outDirFor` 返回同一目录；
  - 显式 `out`：`CCCC` → `DDDD`（同 size、同 mtime）→ 第二次 `reused:true`，runner 只被调用 1 次；
  - 对照：把内容改成 `DDDDDD`（size 变了）→ `reused:false`，runner 被调用第 2 次。
- `plugins/dsh-framedelta/README.md:34` 已写明指纹含“路径 + mtime + size”，`:35` 却概括“改了素材会重跑”。所以**机制属实**，但触发条件很窄：新内容必须改变 bytes 而**不改变 size 且不改变 mtime**（覆盖后还原时间戳、特定同步/解包工具等）。这是元数据级一致性的边界，不是常规编辑就会命中；P2“结果正确性”的评级偏高，更像已知设计取舍 + 文案需要收窄。

## 4. P2 激活超时不能取消注册：机制成立且已复现，表述要改

- `plugins/dsh-framedelta/index.js:142-153`：`apply()` 捕获超时/错误后只记日志、`return () => {}`；不会重新抛，也没有取消信号。
- `index.js:179-185`：`withTimeout` 只做 `Promise.race([promise, timeout])`；`Promise.race` 不会取消 `registerAll()`。
- `index.js:156-168`：`registerAll()` 唯一 `await` 是 `loadDefineTool()`（动态 import）；等它返回后仍会执行 `ctx.tools.register(tool)`，即使 `apply()` 早已超时返回。
- **实跑**（真实的 `apply()`，测试用的 stub ctx，`DSH_TOOLS_PATH` 指向一个顶层 `await` 21 秒的模块，模拟依赖加载卡住）：
  - `20031 ms` 后 `apply()` 返回一个函数（空 disposer），日志 `registerAll timed out after 20000ms`，此时 `registered=[]`；
  - 调用返回的 disposer 后仍为 `[]`；
  - 再等 2.5 秒，迟到注册完成：`registered=["framedelta"]`，`unregistered=[]`。
- 需要校正的说法：“`apply()` 认为插件加载失败”不准确——它吞了错误并向宿主返回了一个可调用但无操作的 disposer；宿主不一定把它标成失败，实际后果是告警日志/`last-apply` 与真实注册状态不一致，且无清理句柄。
- **可达性窄**：正常路径 `loadDefineTool()` 很快（本机装 link 时 import 失败后立刻兜底），只有该 import 卡住超过 20 秒才会触发。现有测试没有覆盖超时后的迟到注册。

## 5. P3 片尾白场持续时间证据：成立，已复现

- `gif_digest.py:937-940`：`persist = ceil(fade_blank_persist_ms / dt)`，默认 120ms；`win=4`（400ms）。
- `gif_digest.py:943-956`：从非极端帧进入极端帧后，检查 `all(extreme(k) for k in range(e, min(nf, e + persist + 1)))`。`min(nf, ...)` 在片尾把窗口截到最后一个下标，所以只剩一帧白时序列只有 `[e]`，`all()` 为真。
- **实跑**（60 帧 × 100ms 合成，普通灰 60 → 白 255；合成 pairs 中灰度跳变那对设为 `motion` 以避免 jump 抑制，调用真实 `fade_events`）：
  - 最后一帧白（59）：输出 `[('blank', 55, 59, 400.0)]`；
  - 最后两帧白（58–59）：输出 `[('blank', 54, 58, 400.0)]`；
  - 单帧白在中间（30）：`[]`；
  - 连续两帧白在中间（30–31）：`[]`（闪白过滤在中间样本上生效）。
- 现有 `tools/test_fades.py` 的 `test_flash_not_blank` 只测中段闪白，`test_blank_tail` 用尾段 50 帧白场，均没覆盖“最后一帧/最后两帧白”的边界；`test_fades.py` 实跑 exit 0（12 组），说明这个边界是测试盲区。
- 结论：不是“所有白场都错”，而是**片尾样本没有足够的后续帧证明 120ms 持续仍被当成 blank**；属于真实的边界误报。修复时需在 `e + persist > nf` 时决定“要求帧长度不足时不算”还是“用已有时长/时间戳补齐”，并补上述回归用例。

## 补充说明

- 分享正文本身注明“静态审查、未独立运行测试、不穷尽”。本轮将其中 1、3、4、5 做了受控的最小实跑，2 为确定性源码时序证明。
- 现有测试基线：`python tools/test_fades.py` exit 0（12 组）；`node --test plugins/dsh-framedelta/test/run-cache.test.mjs` exit 0（8 tests）。
- 本轮未改任何业务代码；工作区除上一轮确认的 `plugins/dsh-framedelta/package.json` 的 `engines.dsh` 改动外，新增了本报告（未提交）。`tmp/` 下有复现脚本与抓取产物（gitignored）。
