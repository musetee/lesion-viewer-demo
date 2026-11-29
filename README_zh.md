> English README: [README.md](README.md) · 在线演示 Live demo: https://lesion.musetee.org（DNS 配置完成后可用）

# 病灶变化查看器 · Lesion Change Viewer（合成演示原型）

> ⚠️ **合成演示数据 / Synthetic demo – not for clinical use。**
> 背景是公开的 MNI ICBM152 2009c 模板，病灶、随访变化、“AI 预测”全部由程序合成；没有任何患者/机构数据。仅用于演示界面与读片反馈流程，**不能用于临床**。

基于 [niivue](https://github.com/niivue/niivue)（WebGL2）的浏览器查看器：基线 t0 与随访 t1 并排对比，叠加 / 闪烁 / 滑动三种对比模式，3D 病灶着色，病灶表，AI 置信度滑块，读片反馈面板（可导出 / 导入 JSON，供 human-in-the-loop 回灌）。

## 1. 怎么打开

无需服务器、无需联网，**双击即可**（`file://`）：

| 文件 | 说明 |
|---|---|
| `index.html`（约 5 MB） | **推荐**，也是 GitHub Pages / 在线站点使用的入口。自包含单文件，所有 JS、CSS 与影像数据（base64）都内联，无需 `assets/`。 |
| `viewer_standalone.html` | 与 `index.html` 内容完全相同的单文件副本，方便单独拷贝/邮件发送。 |

本仓库不包含 `assets/` 目录；运行 `npm run build` 会重新生成 `index.html`、`viewer_standalone.html` 和 `assets/`。

浏览器需支持 WebGL2（近年的 Chrome / Edge / Firefox / Safari 均可）。**不要**因为想读本地 NIfTI 而改用 `fetch`——`file://` 下会被拦截，所以数据是内联的。

重新构建（需 Node ≥ 18）：

```bash
npm install            # @niivue/niivue + esbuild
node scripts/build_viewer.mjs    # 生成 index.html、viewer_standalone.html、assets/
```

## 2. 功能（均为真实可用，除非标注）

**打开即读片**：载入后自动选中一个代表性病灶（AI 判对的、体积最大的“增大”灶，当前为 L01），十字光标跳到该层、聚焦放大 ×2、表格行高亮，医生第一眼就看到“病灶长大”。

- **并排**：左 t0、右 t1，两个 niivue 实例，十字光标/切片/缩放同步；视图可选 轴位 / 多平面 / 冠状 / 矢状。
- **标注叠加**：默认**轮廓**（不遮挡下方 FLAIR 信号，不透明度 0.85），可切**填充**（默认不透明度 0.35，`O` 键）；**按住空格**临时隐藏叠加（等同 PACS 的 annotations off）；标注来源可切 AI 预测 / 参考标注 GT / 关闭。
- **叠加（Overlay）**：t1 上叠加差值图 `t1 − t0`（红＝升高，蓝＝降低）。差值图在生成时已做轻度平滑并**在脑掩膜（腐蚀 3 体素）外置零**，不再有脑边缘一圈伪影。
- **闪烁（Flicker）**：t0/t1 在同一位置交替，0.5–8 Hz 可调，可暂停（`F`）。
- **滑动（Swipe）**：分隔线左 t0 / 右 t1；十字线由统一的叠加层绘制，**贯穿分隔线、左右严格共线**。
- **3D**：半透明脑表面 + 病灶网格，按变化类型着色（新发 红、增大 橙、缩小 蓝、消失 青、稳定 灰），可旋转/自动旋转；t0 / t1 / 叠合；**病灶旁显示 ID 标签**（与表格对应，旋转时跟随），选中病灶金黄。
- **聚焦放大**：选中病灶时自动以病灶为中心 ×2 放大（`Z` 开关），“复位 1×”恢复；多平面视图中不可用。
- **窗宽/窗位**：显示当前 W/L 数值（右键拖动可调，两个窗格同步），“复位”（`W`）、“FLAIR 预设”。
- **方位与坐标**：默认**放射学约定**（患者右在屏幕左，画面角标 R/L/A/S 与约定说明），可切神经学约定；底部状态栏实时显示光标 vox / mm 坐标、t0/t1 的 FLAIR 值和所在病灶 ID。
- **头部信息**：病例、随访间隔“12 个月（合成）”（虚构，写在 `lesions.json: followup_interval_months`）。
- **病灶表**：ID、类型、t0/t1 体积、Δ%、AI 判定、✓/✗。默认**排序：AI 异常（漏检/类型不符/AI-only）→ 有变化 → 稳定**；顶部**类型统计 chips**（全部/AI 异常/新发/增大/缩小/消失/稳定/AI-only，带计数）可点击筛选；◀ 上一个 / 下一个 ▶ / 下一未评 ⏭ 按钮。点击行 → 光标跳转、2D/3D 高亮，2D 图上标注病灶 ID。
- **AI 置信度阈值滑块**：实时更新 2D 叠加（体素概率 ≥ τ）、3D 网格、表格“AI 判定”和汇总。
- **行内更正（读片流水线）**：行内点 ✗（或按 `D`）→ 表格行下直接展开“更正”条（6 个类型单选 + 短评，不切 tab）；点 ✓（或 `A`）同意；`Enter`/“完成”后**自动跳到下一个未评病灶**。按钮已加大到 30×28 px。
- **读片反馈面板**：阅片者 ID、自动计时；选中病灶的同意/不同意/读者类型/评语；**AI 漏检标记**（“点图添加漏检”后点击 2D 图，或 `M` 在十字光标处添加；2D 中为品红球并在图上标注 **M1/M2…** 编号，3D 中同样显示）；总体评语；**导出 / 导入 JSON**。
- 顶部常驻琥珀色横幅 + 画面水印 “SYNTHETIC DEMO”；界面中英双语。

> 读片结果只在浏览器内存里，**不会自动保存或上传**；关闭页面前请导出 JSON。

### 快捷键（按 `?` 也可在界面内查看）

| 按键 | 功能 |
|---|---|
| `↑` `↓` / `P` `N` | 上一个 / 下一个病灶（按表格当前排序/筛选） |
| `U` | 下一未评病灶 |
| `A` | 同意 AI，并跳到下一未评 |
| `D` | 不同意：展开行内更正（类型 + 短评） |
| `Enter` / `Esc` | 完成更正并跳下一未评 / 关闭更正或帮助 |
| `1`–`5` | 模式：并排 · 叠加 · 闪烁 · 滑动 · 3D |
| `[` `]` | AI 置信度阈值 −/+0.05 |
| `Space`（按住） | 临时隐藏标注叠加 |
| `O` | 轮廓 / 填充 |
| `Z` | 聚焦放大开/关 |
| `W` | 复位窗宽窗位 |
| `F` | 闪烁 暂停/继续 |
| `M` | 在十字光标处添加漏检标记 |
| `?` | 显示/关闭快捷键帮助 |

在输入框/文本框里打字时快捷键自动停用。

## 3. 数据：哪些是真实的，哪些是占位 / 合成

| 内容 | 性质 |
|---|---|
| 脑解剖背景 | **真实公开模板**：MNI ICBM152 2009c 非线性非对称（TemplateFlow 下载），1.5 mm、已去颅骨。 |
| “FLAIR”对比度 | **合成**：由模板 T2w 抑制 CSF 得到，不是真实 FLAIR 扫描；因此 WM/GM 对比、脑沟形态都是模板的，不是某个真实受试者。 |
| MS 样病灶（20 个） | **程序合成**：白质内带噪声的椭球（脑室周围 / 近皮质 / 深部白质），FLAIR 高信号。 |
| 变化类型 | 新发 4、增大 4、缩小 3、消失 3、稳定 6（其中 1 个对比度变化：体积不变、信号降到约 45%，GT 标稳定）。类型由实测体积判定：t0=0 新发；t1=0 消失；Δ>+25% 增大；Δ<−25% 缩小；其余稳定。 |
| t1 采集模拟 | 刚性错位（旋转约 2–3°、平移约 1.5–2.5 mm）→ 偏置场 + Rician 噪声 → 用 NCC+Powell 刚性配准回 t0（残差见 `lesions.json: registration`，约 0.16 mm）。t1 因重采样略显模糊，这是有意保留的真实感。 |
| “模型预测” | **占位 / 模拟**：GT + 扰动。1 个漏检（L20）、2 个假阳性（FP1 置信 0.74，FP2 0.36）、1 个类型错误（一个“增大”被判“稳定”）、若干中低置信度病灶，用来演示滑块。**不是任何真实模型的输出**。 |
| 反馈 → 生成器/课程学习 | 只提供 **schema** 与 `scripts/feedback_to_curriculum.py` 这个最小转换示例（输出样本权重、额外阳性、难负例、类型混淆）。生成器本身尚未读取反馈。 |

许可、来源与引用见 [`DATA_LICENSE.md`](DATA_LICENSE.md)。

## 4. 目录

> 演示封面图：`screenshots/00_hero.png`（= `00_hero_en.png`，英语）与 `00_hero_de.png`（德语）；并排 + 轮廓 + 聚焦在增大病灶 L01。

### 界面语言（EN / DE / 中文）

- **默认英语**（面向德国医院医生）。右上角切换器 `EN | DE | 中文`，切换即时生效、无需刷新。
- 选择保存在 `localStorage` 键 `lcv-lang`。
- URL 参数优先：`viewer_standalone.html?lang=de`（也接受 `en` / `zh` / `zh-CN` / `de-DE`，非法值忽略）；带参数打开时同时写入 `localStorage`。
- `<html lang>`、页面标题、横幅与水印随语言更新（水印：`SYNTHETIC DEMO` / `SYNTHETISCHE DEMO` / `合成演示`）。
- 词典在 `src/i18n.js`（`en`/`de`/`zh` 键集合必须一致，`screenshot.py` 会校验）；德语中不确定的术语在词典里用 `[?]` 注释标出。
- **导出的反馈 JSON 不随语言变化**：字段名与枚举值（`verdict=agree/disagree`、`reader_type=new/enlarged/…`）始终为英文。
- 仍然是**合成演示数据，不能用于临床**。

```
index.html / viewer_standalone.html   查看器（构建产物，可直接打开）
assets/app.js, assets/data.js         index.html 使用的脚本与内联数据
src/                                  main.js、i18n.js（三语词典）、style.css、template.html（查看器源码）
scripts/make_synthetic_pair.py        合成数据生成（固定种子，可复现）
scripts/build_viewer.mjs              打包（esbuild）并内联数据
scripts/screenshot.py                 Playwright 截图 + 像素/console/交互验证（含语言检查，共 63 项）
scripts/feedback_to_curriculum.py     反馈 JSON → 课程学习提示（示例）
data/                                 t0/t1、GT、AI 概率图等 NIfTI + lesions.json + meshes.json
examples/                             由截图脚本真实导出的反馈示例 JSON 和转换结果
screenshots/                          截图与 verification.json
DATA_LICENSE.md                       数据来源、许可、引用
```

`data/` 内容：

| 文件 | 说明 |
|---|---|
| `t0.nii.gz`, `t1.nii.gz` | uint8 类 FLAIR，1.5 mm，105×130×112，t1 已配准回 t0 |
| `gt_change.nii.gz` | GT 变化标签：1 新发、2 增大、3 缩小、4 消失、5 稳定（覆盖 t0∪t1 病灶区域） |
| `lesion_id.nii.gz` | 病灶编号 1..20 |
| `pred_prob.nii.gz` / `pred_id.nii.gz` | 模拟模型概率（0–100，百分比）/ 概率块所属编号（1–20 为 GT 病灶，21–22 为假阳性） |
| `diff.nii.gz` | int16，`t1 − t0`（高斯平滑 σ=0.8，**脑掩膜腐蚀 3 体素外置零**，截断到 ±127） |
| `lesions.json` | 病灶清单（id、类型、t0/t1 体积 mm³、Δ%、质心体素坐标/mm 坐标、模拟 AI 结果、配准残差、种子等） |
| `meshes.json` | 3D 用的 marching-cubes 网格（mm 坐标，每病灶 t0/t1 各一个） |

## 5. 读片反馈 JSON schema（`lesion-change-feedback/1.0`）

```jsonc
{
  "schema": "lesion-change-feedback/1.0",
  "app_version": "1.1.0",
  "synthetic_demo": true,
  "exported_at": "2026-11-28T10:20:00.000Z",        // ISO 8601, UTC
  "case_id": "SYNTH-001",
  "data_version": { "generator": "make_synthetic_pair.py", "generator_version": "1.0.0",
                    "seed": 20260101, "shape": [105,130,112], "voxel_size_mm": 1.5, "background": "..." },
  "reader": { "id": "R01", "session_started_at": "ISO", "reading_time_s": 312 },
  "ai_threshold": 0.5,                               // 导出时的置信度阈值
  "lesion_feedback": [                               // 每个参考病灶 + 每个 AI-only 候选一条，共 22 条
    { "lesion_id": "L14", "index": 14,
      "kind": "reference_lesion",                    // 或 "ai_only_candidate"
      "reference_type": "enlarged",                  // 候选为 null
      "centroid_vox": [x,y,z], "centroid_mm": [x,y,z],
      "ai_decision": { "status": "type_mismatch",    // match | type_mismatch | missed | ai_only | below_threshold
                       "confidence": 0.6, "pred_type": "stable", "threshold": 0.5 },
      "verdict": "disagree",                         // agree | disagree | unreviewed（针对该 AI 判定）
      "reader_type": "enlarged",                     // 读者认为的类型：new|enlarged|shrunk|vanished|stable|not_a_lesion|null
      "comment": "" } ],
  "missed_lesions": [                                // 读者标记的 AI 漏检
    { "id": "M1", "centroid_vox": [43,72,25], "centroid_mm": [x,y,z], "comment": "", "added_at": "ISO" } ],
  "overall_comment": ""
}
```

字段设计要点（便于回灌）：

- 体素坐标 `centroid_vox` 是 `data/*.nii.gz` 的数组下标（0 起、文件存储顺序），`centroid_mm` 是同一网格的 RAS 世界坐标；`lesion_id` 与 `lesions.json` 中的 `id` 对应；`data_version` 用于确认反馈对应的数据版本。
- `verdict=disagree` 且 `kind=reference_lesion` → 难例：提高该病灶/该类型的采样权重；`reader_type` 给出读者更正的类型（可统计 `pred_type → reader_type` 混淆）。
- `kind=ai_only_candidate` 且 `disagree` → 难负例（假阳性）；`missed_lesions` → 额外阳性，可作为新的 GT blob 种子（质心 + 评语）。
- `reading_time_s` 可作为难度/置信的辅助信号。
- `python scripts/feedback_to_curriculum.py examples/feedback_example.json -o hints.json` 演示了转换；`examples/` 里的 JSON 是截图脚本真实导出的（内容为脚本填的演示文字）。

## 6. 重新生成数据 / 重新验证

```bash
python -m venv _work/venv && _work/venv/bin/pip install -r requirements.txt
_work/venv/bin/python scripts/make_synthetic_pair.py            # 默认种子 20260101，约 20 秒；输出到 data/
#   --seed N  换种子； --phantom  强制用纯程序 phantom； --template-cache DIR  模板缓存目录(默认 _work/tpl)
node scripts/build_viewer.mjs                                   # 重新打包并内联数据

# 截图 + 自动验证（Playwright 需先装 chromium；用 SwiftShader 软件 WebGL，无需 GPU）
_work/venv/bin/playwright install chromium
_work/venv/bin/python scripts/screenshot.py                     # 输出 screenshots/*.png 与 verification.json
```

首次生成需联网下载模板（约 40 MB，缓存在 `_work/tpl`）；同种子重跑结果逐体素一致（已验证 7 个 NIfTI 与 `lesions.json`）。

## 7. 已知限制

- **仅为演示**：病灶形状简化（噪声椭球），没有 MS 典型的 Dawson 指、环形强化、T1 黑洞、脑萎缩进展等；大小分布和部位分布不代表真实队列。
- 类 FLAIR 由 T2w 模板派生，灰白质对比、皮层/沟回细节与真实 FLAIR 不同；模板是 1.5 mm 重采样，较真实临床 3D FLAIR 粗。t1 比 t0 更模糊（重采样造成）。
- “AI 预测”是模拟的，置信度、假阳性、漏检、类型错误均为人为设定，**不能用于评价任何模型**。表格“类型/体积”来自合成参考标注（由生成参数确定的真值），临床中此类信息要靠模型/配准给出。
- 差值叠加未做强度归一化，偏置场造成的缓慢信号差异仍可能留下零星红/蓝点（显示阈值 ±28 以上才着色）；脑边缘已置零，因此紧贴皮层的真实变化会被掩膜边缘截断 3 体素内的部分。
- 只有 1 个病例、2 个时间点、单一对比度；不支持 DICOM、多病例切换、拖拽加载自备 NIfTI（可在 `main.js` 中扩展）。
- 聚焦放大基于 niivue 的 2D pan/zoom 并用数值求解平移量使病灶居中；多平面视图中禁用；窗口尺寸变化后会重新居中。十字线、病灶/漏检标记 ID、3D 的 ID 标签都是浏览器端的叠加层（不是 niivue 原生元素），3D 标签不做遮挡剔除，病灶密集处会互相重叠。
- 3D 病灶网格是预先计算的（Python marching cubes），AI 概率阈值在 3D 中是按“病灶级置信度”显隐，而 2D 中是按体素概率显示；两者对边界病灶略有差异。
- 反馈只存在页面内存，不做持久化/加密/多用户管理；JSON 不含签名，不具备审计效力。
- 自动验证使用 SwiftShader 软件渲染的 headless Chromium；在真实 GPU 浏览器上的外观与帧率未在此环境测试。`file://` 下已验证；Safari/Firefox 未测。
- 单文件约 5 MB，其中 niivue 约 2.3 MB；首次加载需解码 base64，约 1–2 秒。
- `READER_STUDY_zh.md` 是本仓库的读片研究与产品验证计划，属于项目文档；`runs/`、`_work/`、`node_modules/` 是本地缓存/工具目录，不纳入版本库（见 `.gitignore`）。

## 8. 软件许可

- 本仓库**尚未选定**软件许可证，在所有者选定之前默认保留所有权利。请不要自行添加 LICENSE 文件，也不要替仓库选择 MIT/Apache 等许可证。
- 背景脑模板（MNI ICBM152 2009c）的数据许可与引用见 `DATA_LICENSE.md`，与仓库软件许可相互独立。
- 查看器打包了 [niivue](https://github.com/niivue/niivue)，niivue 有自己的许可证，使用/再分发时需遵守其条款。
