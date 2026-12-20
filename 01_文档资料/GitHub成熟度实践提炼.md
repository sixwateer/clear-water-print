# GitHub 成熟去水印实现：可采纳实践提炼

> 日期：2026-12-20
> 来源：hackcv CPU 三模型实测、IOPaint、OpenNoMark、xianyu-tool、lama-cleaner、comfyui-auto-watermark-mask 等
> 原则：**采纳思路与工程细节，不照搬工程**；结合本项目"纯本地、零安装、HTML 双击即用"定位改造。

---

## 一、决定"效果接近原图"的关键工程细节

### 1. crop 局部裁剪 > 整图 resize（hackcv 实测）
- 大图推理时只裁 mask 周边区域，保留原图高频细节；整图压到模型输入尺寸会把山体/织物纹理压糊。
- **采纳**：后端 LaMa 已分 ROI 推理，确认是 crop 而非 resize；前端 LaMa tiling 也应是局部。

### 2. mask 膨胀 + 羽化（防残影 + 防接缝）
- `dilate 12px` 覆盖边缘残留，`feather 5px` 柔和过渡。
- 硬边界会产生可见接缝，羽化让过渡自然。
- **采纳**：后端 `compose_strict` 目前是硬写回，可加羽化过渡（不改框外，只在框内边缘渐变）。

### 3. 两轮修复（xianyu-tool）
- 第一轮 mask 全覆盖；第二轮缩小 10% 边距修第一轮残留。
- **采纳**：作为后端版的"精细修复"档，普通版保持单轮。

### 4. 分块 overlap + ramp 羽化拼接（hackcv）
- 超长图分块推理，相邻块 overlap，重叠区用线性权重混合，避免接缝。
- 多块 mask 按 IoU 合并，避免同一物体重复擦。
- **采纳**：前端 LaMa tiling 已有 overlap/blend，确认 ramp 权重；后端大图可加。

### 5. 修复后视觉校验 + 保守失败（OpenNoMark）
- 修复后让"视觉专家"检查，有残留则触发一次 mask-only retry；仍失败报 partial，不静默成功。
- 检测与重建分离：detector 返回统一 region 接口，pipeline 不按文件名路由。
- **采纳**：后端 `verify` 质量验证已是雏形，可加"残留→重试"逻辑。

### 6. 羽化贴回（xianyu-tool `_feather_blend`）
- 修复区中心用结果，向边缘 12px 渐变回原图；半径按区域尺寸自适应 `min(12, 半高, 半宽)`。
- **采纳**：这是"看不出修过"的关键，后端版应加。

---

## 二、模型分档（后端版"高两个等级"的抓手）

| 档位 | 模型 | 耗时 | 适用 | 本项目状态 |
|---|---|---|---|---|
| 快 | OpenCV Telea | <50ms | 纯色/渐变背景 | ✅ 已有 |
| 中 | faint/faint_white | 毫秒级 | 浅灰水印、白纸笔记 | ✅ 已有（独有能力） |
| 高 | LaMa | ~2s | 复杂纹理、大 mask | ⚠️ 前端有，后端需 torch |
| 更高 | MI-GAN | ~0.8s | 快速预览 | ❌ 未采纳（可选） |

**后端版要比普通版高两个等级**：普通版止于 Telea+faint；后端版应叠加 LaMa（复杂纹理终稿）+ 源头解析（无损）+ 两轮修复 + 羽化 + 视觉校验。

---

## 三、水印类型识别矩阵（IOPaint）
- 文字水印 → PowerPaint/text
- 大面积连续 → LaMa
- 复杂纹理 → ZITS
- 固定模板 → 反向 Alpha（本项目已有 `reverse_alpha.py`）
- **采纳**：本项目 `detect` 已有 content_type 识别，可扩展为"类型→框架"推荐矩阵。

---

## 四、诚实边界（都强调做不到的事）
- 近不可见的水印，任何检测器都救不了。
- 超大半图 mask 需语义补全，专用模型才行。
- -openmark 明确"targets small-to-medium high-confidence visible marks，不做通用物体移除"。
- **本项目应对**：简介写清边界，不承诺"任意照片无痕"。

---

## 五、本轮改造优先级（后端版高两级）
1. 羽化贴回（feather blend）——效果最接近原图的关键
2. 两轮修复（残留重试）——后端版专属精细档
3. 修复后视觉校验 + partial 诚实上报
4. 类型→框架推荐矩阵（detect 扩展）
5. LaMa 后端可用性（torch 安装 + crop 策略确认）
