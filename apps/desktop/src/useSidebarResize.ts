/**
 * 左侧栏拖拽调整宽度（原型版式增强）。
 *
 * 交互契约：
 * - 指针拖动：`pointerdown` 记录起点，`pointermove` 按水平位移更新宽度；
 * - 键盘：`ArrowLeft` / `ArrowRight` 每次 ±16px；
 * - 双击复位默认宽度；
 * - 拖动期间禁用文本选择并显示 `col-resize` 光标，结束后恢复。
 *
 * 宽度本身只保存在内存（与 `sideCollapsed` 一致），不写入 settings。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  clampSidebarWidth,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_STEP,
} from "./sidebarWidth";

interface SidebarDrag {
  pointerId: number;
  startX: number;
  startWidth: number;
}

export interface SidebarResizeController {
  width: number;
  resizing: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  reset: () => void;
}

export function useSidebarResize(): SidebarResizeController {
  const [width, setWidth] = useState(SIDEBAR_WIDTH_DEFAULT);
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<SidebarDrag | null>(null);

  useEffect(() => {
    if (!resizing) {
      return;
    }
    const { body } = document;
    const previousCursor = body.style.cursor;
    const previousUserSelect = body.style.userSelect;
    body.style.cursor = "col-resize";
    body.style.userSelect = "none";
    return () => {
      body.style.cursor = previousCursor;
      body.style.userSelect = previousUserSelect;
    };
  }, [resizing]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: width,
      };
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setResizing(true);
    },
    [width],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) {
        return;
      }
      setWidth(clampSidebarWidth(drag.startWidth + event.clientX - drag.startX));
    },
    [],
  );

  const finish = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) {
      return;
    }
    dragRef.current = null;
    setResizing(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  }, []);

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    event.preventDefault();
    const delta = event.key === "ArrowLeft" ? -SIDEBAR_WIDTH_STEP : SIDEBAR_WIDTH_STEP;
    setWidth((current) => clampSidebarWidth(current + delta));
  }, []);

  const reset = useCallback(() => {
    setWidth(SIDEBAR_WIDTH_DEFAULT);
  }, []);

  return {
    width,
    resizing,
    onPointerDown,
    onPointerMove,
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
    onKeyDown,
    reset,
  };
}
