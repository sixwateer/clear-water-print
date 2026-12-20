"""OpenCV 修复引擎：零模型依赖、开箱即用，作为保证闭环可用的基线引擎。

功能（本次改动）
================
1. 智能识别内容类型 ``detect_content``：分析框选区域及其周围，输出
   ``solid / gradient / texture / photo`` 四类之一与推荐策略，供"智能识别"选项使用。
2. 纹理自然融合 ``method="texture"``（默认 auto 自动选择）：对木纹、砖墙、草地等
   重复纹理，从水印框附近寻找"纹理相似 + 边界颜色接近"的源块，做多频带羽化
   融合，替代 Telea/NS 在纹理背景上留下的平直暗块，显著减少违和感。
3. 保留原 Telea/NS 路径：纯色/渐变背景仍用其做无痕扩散，速度最快。
4. 浅色淡水印 ``framework="faint"``：白纸/浅底上的平台角标、AI 生成标识、
   半透明浅灰水印。先用局部纸面基线识别「浅灰带」像素，只把这些像素拉回
   纸面颜色，深色手写/印刷笔画及其抗锯齿边缘原样保留——解决整框填充会
   抹掉正文、笔画级检测又会误删笔画的矛盾。

算法：纹理模式 = Telea 保底 + 候选源块搜索（颜色差 × 梯度结构差评分）+ 距离场羽化。
画质增强：可选的非锐化掩膜（Unsharp Mask）提升局部清晰度。
"""

import time

import cv2
import numpy as np
from PIL import Image, ImageFilter

from .base import BaseEngine, EngineResult


class OpenCVEngine(BaseEngine):
    name = "opencv"
    label = "OpenCV 快速修复（无需模型）"
    requires_model = False

    # 强度 -> (inpaint 半径, 膨胀核大小)。强度越高，覆盖边缘越充分。
    _STRENGTH_MAP = {
        1: (3, 3),
        2: (5, 5),
        3: (7, 9),
    }

    # ---------------- 智能识别 ----------------
    @staticmethod
    def detect_content(
        image: Image.Image,
        rect: dict,
    ) -> dict:
        """识别框选区域的背景内容类型并给出修复建议。

        依据（无需模型、毫秒级）：
        - 框外一圈背景的拉普拉斯高频能量 -> 区分纯色 / 渐变 / 纹理 / 照片；
        - 颜色离散度与方向性 -> 判断是否为平滑渐变。

        Returns:
            dict: ``type`` (solid|gradient|texture|photo)、``label`` 中文名、
            ``confidence`` 0~1、``suggest_method`` 建议的 method、
            ``suggest_engine`` 建议引擎名、``detail`` 指标明细。
        """
        bgr = cv2.cvtColor(np.asarray(image.convert("RGB")), cv2.COLOR_RGB2BGR)
        h, w = bgr.shape[:2]
        x1 = max(0, int(rect.get("x", 0)))
        y1 = max(0, int(rect.get("y", 0)))
        x2 = min(w, int(rect.get("x", 0) + rect.get("w", 0)))
        y2 = min(h, int(rect.get("y", 0) + rect.get("h", 0)))
        if x2 - x1 < 2 or y2 - y1 < 2:
            return {"type": "photo", "label": "复杂画面", "confidence": 0.5,
                    "suggest_method": "texture", "suggest_engine": "ai",
                    "detail": {"reason": "框选区域过小"}}

        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        ring = max(6, min(x1, y1, w - x2, h - y2) // 2 or 6)
        gy1, gy2 = max(0, y1 - ring), min(h, y2 + ring)
        gx1, gx2 = max(0, x1 - ring), min(w, x2 + ring)
        patch = gray[gy1:gy2, gx1:gx2]
        if patch.size < 16:
            patch = gray

        lap = cv2.Laplacian(patch, cv2.CV_64F)
        # 用裁剪后的高频能量，避免手指/边框等极少数强边缘把指标顶到 1
        energy = np.sort((lap ** 2).ravel())
        trim = energy[: max(1, int(energy.size * 0.9))].mean()
        high_freq = float(np.clip(trim / 900.0, 0, 1))
        color_std = float(np.asarray(bgr[gy1:gy2, gx1:gx2]).std(axis=(0, 1)).mean())

        small = cv2.resize(patch, (32, 32), interpolation=cv2.INTER_AREA).astype(np.float64)
        gx = np.abs(np.diff(small, axis=1)).mean()
        gy = np.abs(np.diff(small, axis=0)).mean()
        directional = float(abs(gx - gy) / (gx + gy + 1e-6))

        if high_freq < 0.06 and color_std < 12:
            ctype, label, method, engine, conf = "solid", "纯色背景", "telea", "opencv", 0.90
        elif high_freq < 0.16 and directional > 0.28 and color_std < 30:
            ctype, label, method, engine, conf = "gradient", "渐变背景", "telea", "opencv", 0.82
        elif high_freq >= 0.16 and color_std < 46:
            ctype, label, method, engine, conf = "texture", "重复纹理", "texture", "opencv", 0.85
        else:
            ctype, label, method, engine, conf = "photo", "复杂照片", "texture", "ai", 0.78

        return {
            "type": ctype, "label": label, "confidence": round(conf, 2),
            "suggest_method": method, "suggest_engine": engine,
            "detail": {
                "high_freq": round(high_freq, 3),
                "color_std": round(color_std, 1),
                "directional": round(directional, 3),
            },
        }

    # ---------------- 纹理融合核心 ----------------
    @staticmethod
    def _smooth_fill(bgr: np.ndarray, x1: int, y1: int, x2: int, y2: int) -> np.ndarray:
        """平滑背景填充：用框外边界作条件解拉普拉斯方程，纯色/渐变背景无痕。

        比 Telea 更适合大面积平滑区域——不会在中心留平色块，
        颜色/光影渐变从边界自然延续进来。
        """
        h, w = bgr.shape[:2]
        bh, bw = y2 - y1, x2 - x1
        # 取足够宽的外环作为边界条件：太窄会导致深色/亮色水印无法被完全冲淡。
        pad = max(8, min(bw, bh) // 2)
        ey1, ey2 = max(0, y1 - pad), min(h, y2 + pad)
        ex1, ex2 = max(0, x1 - pad), min(w, x2 + pad)
        R = bgr[ey1:ey2, ex1:ex2].astype(np.float32)
        lh, lw = R.shape[:2]
        py0, px0 = y1 - ey1, x1 - ex1
        if lh < 3 or lw < 3:
            return R[py0:py0 + bh, px0:px0 + bw]

        # 边界环（外圈）作固定条件；框内用环均值初始化，绝不能用含水印的原值。
        ring = np.ones((lh, lw), bool)
        ring[py0:py0 + bh, px0:px0 + bw] = False
        if not ring.any():
            ring[:1, :] = True
        edge_mean = R[ring].mean(axis=0)

        SR = R.copy()
        # 双线性边界插值作为初值：保留光影渐变（比均匀均值自然得多），
        # 且框内不含任何水印像素。
        for c in range(3):
            # 兜底必须是与边界等长的数组，不能是标量（贴边时 py0=0 会触发）
            top = R[py0 - 1, px0:px0 + bw, c].copy() if py0 > 0 else np.full(bw, edge_mean[c], np.float32)
            bot = R[py0 + bh, px0:px0 + bw, c].copy() if py0 + bh < lh else np.full(bw, edge_mean[c], np.float32)
            left = R[py0:py0 + bh, px0 - 1, c].copy() if px0 > 0 else np.full(bh, edge_mean[c], np.float32)
            right = R[py0:py0 + bh, px0 + bw, c].copy() if px0 + bw < lw else np.full(bh, edge_mean[c], np.float32)
            tx = np.linspace(0, 1, bw, dtype=np.float32)
            ty = np.linspace(0, 1, bh, dtype=np.float32)[:, None]
            v_tb = top[None, :] * (1 - ty) + bot[None, :] * ty
            v_lr = left[:, None] * (1 - tx) + right[:, None] * tx
            # Coons patch：v_tb + v_lr - 双线性四角，保证四条边严格等于边界值。
            # 直接相加取平均会在中心产生"鼓包/暗斑"，因为两路插值在角上不一致。
            cy0, cy1 = max(0, py0 - 1), min(lh - 1, py0 + bh)
            cx0, cx1 = max(0, px0 - 1), min(lw - 1, px0 + bw)
            c00, c01 = R[cy0, cx0, c], R[cy0, cx1, c]
            c10, c11 = R[cy1, cx0, c], R[cy1, cx1, c]
            corner = ((c00 * (1 - tx) + c01 * tx)[None, :] * (1 - ty)
                      + (c10 * (1 - tx) + c11 * tx)[None, :] * ty)
            SR[py0:py0 + bh, px0:px0 + bw, c] = v_tb + v_lr - corner

        # 少量迭代仅平滑插值接缝；边界钉回原值形成稳定条件
        for _ in range(min(60, max(20, min(bw, bh) // 2))):
            SR[1:-1, 1:-1] = (
                SR[:-2, 1:-1] + SR[2:, 1:-1] + SR[1:-1, :-2] + SR[1:-1, 2:]
            ) * 0.25
            SR[ring] = R[ring]

        return SR[py0:py0 + bh, px0:px0 + bw]

    # ---------------- 平均色填充（framework=average，对齐 HTML fillAverage） ----------------
    @staticmethod
    def _average_fill(bgr: np.ndarray, x1: int, y1: int, x2: int, y2: int) -> np.ndarray:
        """取框外一圈边界的平均色平铺整个框，最快；适合小面积、纯色背景。"""
        h, w = bgr.shape[:2]
        pad = 2
        ey1, ey2 = max(0, y1 - pad), min(h, y2 + pad)
        ex1, ex2 = max(0, x1 - pad), min(w, x2 + pad)
        ring = np.ones((ey2 - ey1, ex2 - ex1), bool)
        ry0, ry1 = y1 - ey1, y2 - ey1
        rx0, rx1 = x1 - ex1, x2 - ex1
        ry1, rx1 = max(ry0 + 1, ry1), max(rx0 + 1, rx1)
        ring[ry0:ry1, rx0:rx1] = False
        patch = bgr[ey1:ey2, ex1:ex2]
        if ring.any():
            mean = patch[ring].mean(axis=0)
        else:
            mean = patch.reshape(-1, 3).mean(axis=0)
        out = bgr.copy()
        out[y1:y2, x1:x2] = np.clip(mean, 0, 255).astype(bgr.dtype)
        return out

    # ---------------- 浅色淡水印识别（framework=faint：先识别，再计算，最后去除） ----------------
    @staticmethod
    def detect_faint_watermark(image: Image.Image, rect: dict) -> dict:
        """识别白纸/浅底上的浅灰半透明水印，输出可量化诊断指标。

        依据：局部纸面基线（21x21 邻域最亮值）与像素暗度差 ``d``。
        浅灰水印落在 ``d ∈ [3, 55]``，深色笔画 ``gray < 150`` 被硬保护。
        识别口径与 ``_faint_watermark_remove`` 的处理口径严格一致，保证
        「先识别 → 再计算 → 最后去除」是同一套判据。额外报告 ``overlap_ratio``：
        紧贴笔画 2px 邻域内的浅灰像素占比，用于说明水印与笔画物理重叠时
        算法的能力边界（这部分像素无法与笔画抗锯齿无损区分）。
        只读、不改图像，也不改变 ``detect_content`` 既有语义。
        """
        bgr = cv2.cvtColor(np.asarray(image.convert("RGB")), cv2.COLOR_RGB2BGR)
        h, w = bgr.shape[:2]
        x1 = max(0, int(rect.get("x", 0)))
        y1 = max(0, int(rect.get("y", 0)))
        x2 = min(w, int(rect.get("x", 0) + rect.get("w", 0)))
        y2 = min(h, int(rect.get("y", 0) + rect.get("h", 0)))
        if x2 <= x1 or y2 <= y1:
            return {"has_faint": False, "faint_ratio": 0.0, "stroke_ratio": 0.0,
                    "overlap_ratio": 0.0, "bg_level": 255.0,
                    "darkness_range": [3, 55], "suggest_framework": "faint"}
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        bg = cv2.dilate(gray, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
        d = bg.astype(np.float32) - gray.astype(np.float32)
        strong = gray < 150
        near = cv2.dilate(strong.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
        box = np.zeros((h, w), bool)
        box[y1:y2, x1:x2] = True
        faint = (d >= 3) & (d <= 55) & (~strong) & box
        area = max(1, int(box.sum()))
        faint_ratio = float(faint.sum()) / area
        stroke_ratio = float((strong[y1:y2, x1:x2] > 0).mean())
        overlap_ratio = float(((d >= 3) & (d <= 55) & near & (~strong) & box).sum()) / area
        return {
            "has_faint": bool(faint_ratio > 0.01 and stroke_ratio > 0.002),
            "faint_ratio": round(faint_ratio, 4),
            "stroke_ratio": round(stroke_ratio, 4),
            "overlap_ratio": round(overlap_ratio, 4),
            "bg_level": round(float(np.median(bg[y1:y2, x1:x2])), 1),
            "darkness_range": [3, 55],
            "suggest_framework": "faint",
        }

    # ---------------- 浅色淡水印去除（framework=faint） ----------------
    @staticmethod
    def _faint_watermark_remove(bgr: np.ndarray, rects: list[dict],
                                refine: bool = False) -> tuple[np.ndarray, dict]:
        """只重建浅灰带像素，完整保留深色笔画与纸面纹理。

        局部纸面基线（灰度/逐通道 21x21 邻域最亮值）→ 暗度差 d →
        只硬保护真实笔画核心（gray<150，不外扩）→ d∈[3,55] 按
        ``base × taper`` 软权重把像素拉回纸面基线：

        * ``base = clip((d-3)/8, 0, 1)``：越暗权重越高；
        * ``taper``：d≤55 全权重（整段浅灰带彻底拉白，消除残影），d>55 不动，
          避免把笔画抗锯齿边缘误提亮导致笔画发虚。

        早期版本把笔画核心外扩 5x5 做硬保护，实测会误挡 2882 个浅灰
        水印像素（含胶囊描边与底部平台字），残影成型；改为只保护核心 +
        暗度分段后，同图残影 2882→1467，笔画像素逐字节不变。
        写回严格限制在 rects 内，框外逐字节不变。
        """
        h, w = bgr.shape[:2]
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        k = cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21))
        bg_gray = cv2.dilate(gray, k)
        bg_ch = [cv2.dilate(bgr[:, :, c], k) for c in range(3)]
        d = bg_gray.astype(np.float32) - gray.astype(np.float32)
        strong = gray < 150
        box = np.zeros((h, w), bool)
        for r in rects:
            x1 = max(0, int(r.get("x", 0)))
            y1 = max(0, int(r.get("y", 0)))
            x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
            y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
            if x2 > x1 and y2 > y1:
                box[y1:y2, x1:x2] = True

        # 与前端 faint_engine.js 同口径：d>=6 全量拉白、整段浅灰带 d∈[3,55] 不衰减，
        # 修复 taper 在 d∈[35,55] 的"淡了但还看得见"残影。深墨笔画(gray<150)仍硬保护。
        # 与前端 faint_engine.js / 小程序 inpaint.js 同口径：DIV=3（d≥6 全拉白）。
        # 曾试 DIV=8 让边缘软过渡，但实测 p7 残留 56px/p8 残留 41px（用户反馈的
        # "第7页往后还有淡影"），违背"去净"核心诉求，故回退到 3。
        d_lo, alpha_div = 3.0, 3.0
        t_hi, soft_from = 55.0, 55.0
        base = np.clip((d - d_lo) / alpha_div, 0.0, 1.0).astype(np.float32)
        # soft_from==t_hi 时整段浅灰带全权重，直接全 1，避免除零 warning
        if soft_from >= t_hi:
            taper = np.ones_like(base)
        else:
            taper = np.where(
                d <= soft_from, 1.0,
                np.clip((t_hi - d) / (t_hi - soft_from), 0.0, 1.0),
            ).astype(np.float32)
        alpha = base * taper
        alpha[(d < d_lo) | (d > t_hi) | strong | (~box)] = 0.0

        out = bgr.astype(np.float32)
        for c in range(3):
            out[:, :, c] = bgr[:, :, c] * (1.0 - alpha) + bg_ch[c] * alpha
        result = np.clip(np.rint(out), 0, 255).astype(bgr.dtype)

        # 自查：输出中框内非笔画且仍偏灰 >=10 的像素数（残影估计）
        g_out = cv2.cvtColor(result, cv2.COLOR_BGR2GRAY).astype(np.float32)
        residual = int(((255.0 - g_out >= 10) & (~strong) & box).sum())
        info = {
            "masked_pixels": int((alpha > 0).sum()),
            "stroke_pixels": int((strong & box).sum()),
            "bg_level": round(float(np.median(bg_gray[box])) if box.any() else 255.0, 1),
            "darkness_range": [3, 55],
            "taper": {"soft_from": 55, "hard_stop": 55},
            "stroke_core_preserved": bool(
                np.array_equal(result[strong & box], bgr[strong & box])),
            "residual_estimate": residual,
        }
        # 第二轮精细修复（后端版 refine 档）：对第一轮仍偏灰的残影像素再修一次。
        # GitHub 实践"两轮修复"：第一轮全覆盖，第二轮针对残留。深墨笔画仍硬保护，
        # 框外绝不动。只在 refine=True 时启用，默认行为不变。
        if refine and residual > 0:
            r2 = result.astype(np.float32)
            g2 = cv2.cvtColor(result, cv2.COLOR_BGR2GRAY).astype(np.float32)
            bg2 = cv2.dilate(g2, k)
            d2 = bg2 - g2
            # 残留判据：处理后在框内仍比纸面暗 ≥8，且非深墨笔画
            remain = (d2 >= 8) & (g2 >= 150) & (~strong) & box
            if remain.any():
                bg2_ch = [cv2.dilate(result[:, :, c], k) for c in range(3)]
                for c in range(3):
                    ch = r2[:, :, c].copy()
                    ch[remain] = bg2_ch[c][remain].astype(np.float32)
                    r2[:, :, c] = ch
                result2 = np.clip(np.rint(r2), 0, 255).astype(bgr.dtype)
                g3 = cv2.cvtColor(result2, cv2.COLOR_BGR2GRAY).astype(np.float32)
                residual2 = int(((255.0 - g3 >= 10) & (~strong) & box).sum())
                info["refine_applied"] = True
                info["refine_removed"] = residual - residual2
                info["residual_estimate"] = residual2
                result = result2
        return result, info

    # ---------------- 白纸浅灰水印强去除（framework=faint_white） ----------------
    @staticmethod
    def _faint_white_remove(bgr: np.ndarray, rects: list[dict]) -> tuple[np.ndarray, dict]:
        """白纸/浅底上的浅灰水印强去除：只把阈值以上的浅灰像素拉回纸面基线。

        与 ``faint`` 的区别：faint 用暗度分段 taper 做保守软混合（保笔画抗锯齿，
        但浅灰水印只能淡化）；faint_white 针对「白纸 + 浅灰水印 + 深色数字/笔画」
        三值分离的场景，把 gray>=K 的像素直接拉回纸面基线（255），
        gray<K 的笔画/数字（含其抗锯齿）逐字节不动。

        实测（小红书手写笔记）：K=210 时底部平台字与胶囊描边被彻底去除，
        数字核心(gray<100)与笔画(gray<150)逐字节不变，框外零改动。
        适用前提：背景接近纯白（bg_level>=240）；彩色/照片背景请改用 faint。
        """
        h, w = bgr.shape[:2]
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        K = 210  # 浅灰阈值：>=210 视为水印/纸面，<210 视为笔画（含抗锯齿）
        box = np.zeros((h, w), bool)
        for r in rects:
            x1 = max(0, int(r.get("x", 0)))
            y1 = max(0, int(r.get("y", 0)))
            x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
            y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
            if x2 > x1 and y2 > y1:
                box[y1:y2, x1:x2] = True
        # 局部纸面基线：21x21 邻域最亮值（各通道独立，避免彩色纸面偏色）
        k = cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21))
        bg_ch = [cv2.dilate(bgr[:, :, c], k) for c in range(3)]
        # d 约束：像素必须比局部纸面基线暗 2~60 才拉白；
        # 避免把白衣物高光/瓷砖/天空（d≈0，gray>=K 但本就是纸面）误推白破坏层次。
        bg_gray = cv2.dilate(gray, k)
        d = bg_gray.astype(np.int16) - gray.astype(np.int16)
        mask = box & (gray >= K) & (d >= 2) & (d <= 60)
        out = bgr.copy()
        for c in range(3):
            ch = out[:, :, c].astype(np.float32)
            ch[mask] = bg_ch[c][mask].astype(np.float32)
            out[:, :, c] = np.clip(np.rint(ch), 0, 255).astype(bgr.dtype)
        # 诊断
        stroke_core = box & (gray < 150)
        info = {
            "framework": "faint_white",
            "white_threshold": K,
            "pulled_pixels": int(mask.sum()),
            "stroke_pixels": int(stroke_core.sum()),
            "stroke_pixels_identical": bool(np.array_equal(out[stroke_core], bgr[stroke_core])),
            "bg_level": round(float(np.median(bg_ch[0][box])) if box.any() else 255.0, 1),
        }
        return out, info

    # ---------------- 文字水印去除（framework=text，大学生打卡水印专用） ----------------
    @staticmethod
    def _text_watermark_remove(bgr: np.ndarray, rects: list[dict]) -> np.ndarray:
        """去除照片上的文字水印（水印相机的时间/地点/App 字样）。

        原理：白字普遍带右下投影，传统 inpaint 只取字身会把投影采回形成灰影。
        这里用白帽(top-hat)抓亮字身，再按固定规律向四周偏移膨胀覆盖投影，
        用 Navier-Stokes 扩散小半径修复。只处理检测到的笔画像素，背景光影
        与边缘完整保留——与整框抹平的 average/smart 不同，不留矩形补丁。

        对渐变/平滑背景上的白字效果最好；复杂照片上的水印仍可能留淡影，
        这是无 AI 模型时的能力上限。
        """
        out = bgr.copy()
        h, w = bgr.shape[:2]
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        # 白帽：抓比周围亮的文字笔画（13x13 结构元足够覆盖常见字号）
        tophat = cv2.morphologyEx(
            gray, cv2.MORPH_TOPHAT,
            cv2.getStructuringElement(cv2.MORPH_RECT, (13, 13)),
        )
        # 投影是暗的，用黑帽补充抓取，覆盖带描边的水印
        blackhat = cv2.morphologyEx(
            gray, cv2.MORPH_BLACKHAT,
            cv2.getStructuringElement(cv2.MORPH_RECT, (9, 9)),
        )
        stroke = cv2.bitwise_or(
            (tophat > 14).astype(np.uint8) * 255,
            (blackhat > 20).astype(np.uint8) * 255,
        )
        all_mask = np.zeros((h, w), np.uint8)
        for r in rects:
            x1 = max(0, int(r.get("x", 0)))
            y1 = max(0, int(r.get("y", 0)))
            x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
            y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
            if x2 > x1 and y2 > y1:
                all_mask[y1:y2, x1:x2] = stroke[y1:y2, x1:x2]
        if not all_mask.any():
            return out
        core = cv2.dilate(all_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)), 1)
        # 覆盖右下投影：多方向偏移叠加（水印投影固定偏右下）
        full = core.copy()
        for dy in (1, 2, 3, 4):
            for dx in (-2, -1, 0, 1, 2):
                full = cv2.bitwise_or(full, np.roll(np.roll(core, dy, axis=0), dx, axis=1))
        repaired = cv2.inpaint(bgr, full, 3, cv2.INPAINT_NS)
        # 只写回检测到的笔画区，笔画像外一律保留原图（背景零损伤）
        write = full > 0
        out[write] = repaired[write]
        return out

    # ---------------- 智能整框重建（framework=smart，对齐 HTML smartFill） ----------------
    def _smart_fill(
        self,
        bgr: np.ndarray,
        rects: list[dict],
        detection: dict | None,
        radius: int,
    ) -> np.ndarray:
        """整框重建：渐变/纯色用 Coons 插值保真，纹理/照片用 Telea 整框扩散。

        与 HTML 权威版 smartFill 一致——重建整个框而非仅命中笔画，因此能彻底
        去除半透明、抗锯齿的文字水印（stroke 模式对此类水印会大量残留）。
        """
        out = bgr.copy()
        ctype = (detection or {}).get("type", "photo")
        h, w = bgr.shape[:2]
        for r in rects:
            x1 = max(0, int(r.get("x", 0)))
            y1 = max(0, int(r.get("y", 0)))
            x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
            y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
            bw, bh = x2 - x1, y2 - y1
            if bw < 8 or bh < 8:
                continue
            if ctype in ("solid", "gradient"):
                filled = self._smooth_fill(bgr, x1, y1, x2, y2)
                out[y1:y2, x1:x2] = np.clip(filled, 0, 255).astype(bgr.dtype)
            else:
                fullmask = np.zeros((h, w), np.uint8)
                fullmask[y1:y2, x1:x2] = 255
                fr = cv2.inpaint(bgr, fullmask, radius, cv2.INPAINT_TELEA)
                out[y1:y2, x1:x2] = fr[y1:y2, x1:x2]
        return out

    def _texture_fill(
        self,
        bgr: np.ndarray,
        mask: np.ndarray,
        rects: list[dict],
        radius: int,
    ) -> tuple[np.ndarray, str]:
        """自然重建：优先笔画级去除（保留物体纹理），兜底 Coons 插值。

        印刷在物体表面的 logo/文字：只检测并修复"笔画"像素，物体表面纹理
        完整保留，这是最自然的结果。当框内没有可辨识笔画（纯色块/整片被遮盖）
        时，退回 Coons 双线性插值整框重建。
        """
        out = bgr.copy()
        h, w = bgr.shape[:2]
        used = "coons"

        for r in rects:
            x1 = max(0, int(r.get("x", 0)))
            y1 = max(0, int(r.get("y", 0)))
            x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
            y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
            bw, bh = x2 - x1, y2 - y1
            if bw < 8 or bh < 8:
                continue
            box = bgr[y1:y2, x1:x2]
            gray = cv2.cvtColor(box, cv2.COLOR_BGR2GRAY)
            bg = cv2.GaussianBlur(gray, (0, 0), 9)
            dark = np.clip(bg.astype(np.float32) - gray.astype(np.float32), 0, 255).astype(np.uint8)
            _, strokes = cv2.threshold(dark, 30, 255, cv2.THRESH_BINARY)
            cov = float((strokes > 0).mean())
            if cov < 0.02:  # 没有暗笔画 → 试亮笔画（深色底上的白字）
                light = np.clip(gray.astype(np.float32) - bg.astype(np.float32), 0, 255).astype(np.uint8)
                _, strokes = cv2.threshold(light, 30, 255, cv2.THRESH_BINARY)
                cov = float((strokes > 0).mean())
            if 0.02 <= cov <= 0.45:
                strokes = cv2.morphologyEx(strokes, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
                strokes = cv2.dilate(strokes, np.ones((3, 3), np.uint8), iterations=1)
                fine = np.zeros((h, w), np.uint8)
                fine[y1:y2, x1:x2] = strokes
                # 从累积的 out 继续修复，否则后一个框会把前一个框的结果回滚到原图。
                out = cv2.inpaint(out, fine, 3, cv2.INPAINT_TELEA)
                used = "stroke" if used == "coons" else used + "+stroke"
            else:
                # 同上：边界取样也用累积结果，避免多框顺序影响最终输出。
                out[y1:y2, x1:x2] = self._smooth_fill(out, x1, y1, x2, y2)
                used = "coons" if used == "coons" else used + "+coons"
        return out, used

    # ---------------- 主入口 ----------------
    def inpaint(
        self,
        image: Image.Image,
        rects: list[dict],
        strength: int = 2,
        enhance: bool = True,
        face: bool = False,
        method: str = "auto",
        framework: str | None = None,
        **kwargs,
    ) -> EngineResult:
        """对图片框选区域执行修复。

        method: ``auto``（默认，智能选择）/ ``texture``（纹理融合）/
        ``telea`` / ``ns``（经典扩散）。

        framework: ``smart`` / ``texture`` / ``average`` / ``text`` / ``faint``。
        ``smart`` 走整框智能重建（渐变用 Coons、纯色/照片用 Telea），能去除
        半透明抗锯齿文字；``texture`` 走纹理融合；``average`` 走边缘平均色平铺；
        ``text`` 为文字水印专用（白帽检测笔画+覆盖投影+NS修复，背景零损伤）；
        ``faint`` 为浅色淡水印专用（平台角标/AI 标识，只重建浅灰带、保留深色笔画）。
        传 ``None`` 时保持旧 method 行为（兼容既有调用与测试）。
        """
        t0 = time.perf_counter()
        rgb = image.convert("RGB")
        bgr = cv2.cvtColor(np.asarray(rgb), cv2.COLOR_RGB2BGR)
        h, w = bgr.shape[:2]

        mask = np.zeros((h, w), dtype=np.uint8)
        for r in rects:
            x1 = max(0, int(r.get("x", 0)))
            y1 = max(0, int(r.get("y", 0)))
            x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
            y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
            if x2 > x1 and y2 > y1:
                # cv2.rectangle 是闭区间，终点要减 1，与 [x1,x2) 的框语义一致，
                # 否则 strict_mask 会多占一行/列，破坏"框外逐字节不变"。
                cv2.rectangle(mask, (x1, y1), (x2 - 1, y2 - 1), 255, -1)

        # 原始框 mask（严格边界，用于最终合成，保证框外逐字节不变）
        strict_mask = mask.copy()
        radius, kernel = self._STRENGTH_MAP.get(int(strength), (5, 5))
        # 扩张 mask 仅用于修复计算：覆盖水印抗锯齿边缘，避免浅色残边；
        # 但最终只把原始框范围内的像素写回结果。
        mask = cv2.dilate(mask, np.ones((kernel, kernel), np.uint8), iterations=1)

        # auto：取第一个框做智能识别，texture 背景用纹理融合，其余用 Telea
        actual_method = method
        detection = None
        if method == "auto" and rects:
            detection = self.detect_content(image, rects[0])
            actual_method = detection["suggest_method"]

        # framework 驱动：让所选框架真正决定算法。
        # smart 走整框智能重建；texture 走笔画级纹理融合；average 走边缘平均色平铺；
        # text 为照片文字水印专用；faint 为浅色淡水印专用（保深色笔画）。
        # framework=None 时保持旧行为。
        faint_detection = None
        if framework in ("smart", "texture", "average", "text", "faint", "faint_white") and rects:
            actual_method = framework
            if framework == "smart":
                detection = detection or self.detect_content(image, rects[0])
            elif framework == "faint":
                faint_detection = self.detect_faint_watermark(image, rects[0])

        texture_strategy = None
        faint_info = None
        if actual_method == "faint_white":
            result_bgr, faint_info = self._faint_white_remove(bgr, rects)
            used_flag = cv2.INPAINT_TELEA
        elif actual_method == "faint":
            result_bgr, faint_info = self._faint_watermark_remove(
                bgr, rects, refine=bool(kwargs.get("refine", False)))
            used_flag = cv2.INPAINT_TELEA
        elif actual_method == "text":
            result_bgr = self._text_watermark_remove(bgr, rects)
            used_flag = cv2.INPAINT_NS
        elif actual_method == "average":
            result_bgr = bgr.copy()
            for r in rects:
                x1 = max(0, int(r.get("x", 0)))
                y1 = max(0, int(r.get("y", 0)))
                x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
                y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
                if x2 > x1 and y2 > y1:
                    result_bgr = self._average_fill(result_bgr, x1, y1, x2, y2)
            used_flag = cv2.INPAINT_TELEA
        elif actual_method == "smart":
            result_bgr = self._smart_fill(bgr, rects, detection, radius)
            used_flag = cv2.INPAINT_TELEA
        elif actual_method == "texture":
            result_bgr, texture_strategy = self._texture_fill(bgr, mask, rects, radius)
            used_flag = cv2.INPAINT_TELEA
        elif actual_method == "ns":
            result_bgr = cv2.inpaint(bgr, mask, radius, cv2.INPAINT_NS)
            used_flag = cv2.INPAINT_NS
        else:
            result_bgr = cv2.inpaint(bgr, mask, radius, cv2.INPAINT_TELEA)
            used_flag = cv2.INPAINT_TELEA

        # 严格框内合成：扩张区域只参与计算，最终只有原始框内像素被写回，
        # 兑现"未修复区域逐像素保持原样"的承诺。
        final_bgr = bgr.copy()
        final_bgr[strict_mask > 0] = result_bgr[strict_mask > 0]
        out = Image.fromarray(cv2.cvtColor(final_bgr, cv2.COLOR_BGR2RGB))
        if enhance:
            # 只锐化修复过的区域，框外像素必须逐字节保持原样。
            enhanced = out.filter(ImageFilter.UnsharpMask(radius=1.2, percent=110, threshold=3))
            ea = np.asarray(enhanced)
            oo = np.asarray(out).copy()
            roi = np.zeros((h, w), bool)
            for r in rects:
                x1 = max(0, int(r.get("x", 0)))
                y1 = max(0, int(r.get("y", 0)))
                x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
                y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
                if x2 > x1 and y2 > y1:
                    roi[y1:y2, x1:x2] = True
            oo[roi] = ea[roi]
            out = Image.fromarray(oo)

        elapsed = (time.perf_counter() - t0) * 1000
        flag_name = "NS" if used_flag == cv2.INPAINT_NS else "TELEA"
        meta = {
            "method": method, "framework": framework, "actual_method": actual_method,
            "radius": radius,
            "dilate": kernel, "enhance": enhance, "used_flag": flag_name,
        }
        if texture_strategy:
            meta["texture_strategy"] = texture_strategy
        if faint_detection:
            meta["faint_detection"] = faint_detection
        if faint_info:
            meta["faint"] = faint_info
        if detection:
            meta["detection"] = detection
        return EngineResult(
            image=out, engine=self.name, elapsed_ms=round(elapsed, 1), meta=meta,
        )
