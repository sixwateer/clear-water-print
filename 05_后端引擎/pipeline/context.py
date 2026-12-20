"""处理上下文与统一结果模型。

ProcessContext 贯穿整个融合流程，记录输入、决策、状态轨迹；
ProcessResult 是对外返回的统一结构，便于集成方消费。
"""

import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from PIL import Image

from .exceptions import PipelineError
from .states import EngineKind, ProcessStatus


@dataclass
class ProcessContext:
    """一次处理请求的完整上下文。"""

    # --- 输入 ---
    image: Image.Image | None = None            # 图片输入（路线 B / Alpha）
    source_url: str | None = None               # 分享链接（引擎 A 输入）
    image_index: int = 0                        # 图集取第几张（从 0 开始，引擎 A 可选）
    watermark_type: str = "auto"                # auto | template | generic
    template_id: str | None = None              # 指定水印模板（Alpha 引擎）
    rects: list[dict] = field(default_factory=list)  # 当前引擎使用的框（可能被检测结果改写）
    user_rects: list[dict] = field(default_factory=list)  # 用户原始框：strict_box 写回边界，永不被检测覆盖
    detected_rects: list[dict] = field(default_factory=list)  # AI 检测框（仅诊断用，不参与 strict 写回）
    strength: int = 2
    enhance: bool = True
    face: bool = False
    authorized: bool = False                    # 合规：授权确认
    prefer_engine: str = "auto"                 # 调用方可指定优先引擎
    framework: str = "smart"                    # 修复框架 smart|texture|average（prompt 已解析为实际值），真正驱动修复算法
    refine: bool = False                        # 两轮精细修复：faint 残留二次清除（后端版精细档）

    # --- 运行时状态 ---
    task_id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    status: ProcessStatus = ProcessStatus.PENDING
    current_engine: EngineKind | None = None
    trace: list[dict] = field(default_factory=list)
    started_at: float = field(default_factory=time.time)
    result_image: Image.Image | None = None
    error: dict | None = None

    def log(
        self,
        event: str,
        *,
        engine: EngineKind | None = None,
        level: str = "info",
        **details,
    ) -> None:
        """追加一条状态轨迹。"""
        self.trace.append({
            "ts": round(time.time(), 3),
            "event": event,
            "engine": engine.value if engine else (
                self.current_engine.value if self.current_engine else None
            ),
            "level": level,
            "status": self.status.value if isinstance(self.status, ProcessStatus) else self.status,
            **details,
        })

    @property
    def elapsed_ms(self) -> float:
        return round((time.time() - self.started_at) * 1000, 1)


@dataclass
class ProcessResult:
    """对外统一结果（不含图像二进制，图像由 API 层编码）。"""

    task_id: str
    status: str
    engine_used: str | None
    lossless: bool
    elapsed_ms: float
    trace: list[dict]
    image: Image.Image | None = None
    error: dict | None = None
    meta: dict[str, Any] = field(default_factory=dict)

    def to_dict(self, *, include_image: bool = False) -> dict:
        d = {
            "task_id": self.task_id,
            "status": self.status,
            "engine_used": self.engine_used,
            "lossless": self.lossless,
            "elapsed_ms": self.elapsed_ms,
            "trace": self.trace,
            "error": self.error,
            "meta": self.meta,
        }
        return d
