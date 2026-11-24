/**
 * 窗口化虚拟列表（M3-02；消息流虚拟滚动）。
 *
 * 口径：
 * - **内容高度自适应**：行高由 `ResizeObserver` 实测（Markdown/用户长文本/图片
 *   都按实际高度绘制，不再使用固定行高切割）；`itemHeight` 仅作为首帧估计
 *   与无布局环境（jsdom/测试）的回落值。
 * - **窗口化**：只挂载可视区 + `overscan` 行，DOM 节点数 O(视口/估算行高)；
 * - **自动滚动**：用户停留在底部时，新消息/流式增量/高度变化自动跟随到底部；
 *   用户主动上滚后暂停跟随（避免打断阅读），切回会话（`resetKey`）时复位。
 * - 高度与视口在真实布局下实测；jsdom 无布局时回落到显式 `height` / 估计行高，
 *   测试仍可确定性驱动滚动（`data-total-items` / `data-visible-items`）。
 */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

export interface VirtualListProps<T> {
  items: T[];
  /** 行高估计值（首帧 + 无布局环境回落）。 */
  itemHeight: number;
  /** 固定视口高度；缺省 = 撑满父容器（真实浏览器中实测高度）。 */
  height?: number;
  overscan?: number;
  renderItem: (item: T, index: number) => ReactNode;
  itemKey: (item: T, index: number) => string;
  testId?: string;
  className?: string;
  /** 会话/视图切换键：变化时清空实测高度并回到最新消息。 */
  resetKey?: string;
  /** 自动跟随到底部（默认开启）。 */
  autoScroll?: boolean;
  /** 滚动位置变化回调（诊断/测试）。 */
  onScrollTopChange?: (scrollTop: number) => void;
}

/** 无布局环境（jsdom）的视口回落值（与历史固定视口一致）。 */
const FALLBACK_VIEWPORT_HEIGHT = 480;
/** 视为「停留在底部」的阈值（像素）。 */
const STICK_THRESHOLD_PX = 24;

/**
 * 返回满足 `offsets[index] <= value` 的最大下标（`0..count`）。
 * `offsets` 为长度 `count + 1` 的前缀和数组。
 */
function findItemAtOffset(offsets: Float64Array, value: number): number {
  const count = offsets.length - 1;
  if (count <= 0) {
    return 0;
  }
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const boundary = offsets[mid] ?? Number.POSITIVE_INFINITY;
    if (boundary <= value) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return Math.min(low, count);
}

interface MeasuredRowProps {
  measureKey: string;
  onMeasure: (key: string, height: number) => void;
  children: ReactNode;
}

/** 单行实测容器：内容高度变化时回传实际高度（rAF 合帧，避免观测循环）。 */
function MeasuredRow({ measureKey, onMeasure, children }: MeasuredRowProps) {
  const rowRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const element = rowRef.current;
    if (!element) {
      return undefined;
    }
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const height =
        element.getBoundingClientRect().height || element.offsetHeight || 0;
      if (height > 0) {
        onMeasure(measureKey, height);
      }
    };
    measure();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(() => {
        if (frame !== null) {
          return;
        }
        frame =
          typeof window.requestAnimationFrame === "function"
            ? window.requestAnimationFrame(measure)
            : window.setTimeout(measure, 0);
      });
      observer.observe(element);
      return () => {
        observer.disconnect();
        if (frame !== null) {
          if (typeof window.cancelAnimationFrame === "function") {
            window.cancelAnimationFrame(frame);
          } else {
            window.clearTimeout(frame);
          }
        }
      };
    }
    return undefined;
  }, [measureKey, onMeasure]);

  return (
    <div ref={rowRef} style={{ display: "flow-root" }}>
      {children}
    </div>
  );
}

export function VirtualList<T>({
  items,
  itemHeight,
  height,
  overscan = 3,
  renderItem,
  itemKey,
  testId,
  className,
  resetKey,
  autoScroll = true,
  onScrollTopChange,
}: VirtualListProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const stickToBottomRef = useRef(true);
  const [scrollTop, setScrollTop] = useState(0);
  /** 实测高度版本号（Map 原地更新，避免为大列表复制数组）。 */
  const [heightVersion, setHeightVersion] = useState(0);
  const [measuredViewport, setMeasuredViewport] = useState(0);

  const onMeasure = useCallback((key: string, measured: number) => {
    const previous = heightsRef.current.get(key);
    if (previous !== undefined && Math.abs(previous - measured) < 0.5) {
      return;
    }
    heightsRef.current.set(key, measured);
    setHeightVersion((version) => version + 1);
  }, []);

  const offsets = useMemo(() => {
    const estimate = Math.max(1, itemHeight);
    const prefix = new Float64Array(items.length + 1);
    let cursor = 0;
    for (let index = 0; index < items.length; index += 1) {
      prefix[index] = cursor;
      const item = items[index];
      const key = item === undefined ? "" : itemKey(item, index);
      const measured = heightsRef.current.get(key);
      cursor += measured !== undefined && measured > 0 ? measured : estimate;
    }
    prefix[items.length] = cursor;
    return prefix;
  }, [heightVersion, itemHeight, itemKey, items]);

  const totalHeight = offsets[items.length] ?? 0;
  const viewportHeight =
    height ?? (measuredViewport > 0 ? measuredViewport : FALLBACK_VIEWPORT_HEIGHT);

  // 真实布局：测量滚动容器高度（固定 height 时以调用方为准）。
  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element || height !== undefined) {
      return undefined;
    }
    const update = () => {
      setMeasuredViewport(element.clientHeight);
    };
    update();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(update);
      observer.observe(element);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [height]);

  // 会话/视图切换：清空实测高度、复位到底部跟随。
  useLayoutEffect(() => {
    if (resetKey === undefined) {
      return;
    }
    heightsRef.current.clear();
    setHeightVersion((version) => version + 1);
    stickToBottomRef.current = true;
    setScrollTop(0);
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [resetKey]);

  // 自动跟随：仅在可实测布局（真实浏览器）且用户处于底部时执行。
  // jsdom 无布局（measuredViewport = 0）保持测试可控，不强制滚动。
  useLayoutEffect(() => {
    if (!autoScroll || measuredViewport <= 0) {
      return;
    }
    if (!stickToBottomRef.current) {
      return;
    }
    const element = containerRef.current;
    if (!element) {
      return;
    }
    const maxScrollTop = Math.max(0, totalHeight - measuredViewport);
    if (Math.abs(element.scrollTop - maxScrollTop) > 0.5) {
      element.scrollTop = maxScrollTop;
      setScrollTop(maxScrollTop);
    }
  }, [autoScroll, measuredViewport, resetKey, totalHeight]);

  const onScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      const element = event.currentTarget;
      const next = element.scrollTop;
      setScrollTop(next);
      stickToBottomRef.current =
        element.scrollHeight - next - element.clientHeight <= STICK_THRESHOLD_PX;
      onScrollTopChange?.(next);
    },
    [onScrollTopChange],
  );

  const itemCount = items.length;
  const firstVisible = findItemAtOffset(offsets, scrollTop);
  const lastVisible = findItemAtOffset(offsets, scrollTop + viewportHeight);
  const first = Math.max(0, firstVisible - overscan);
  const last = Math.min(itemCount, lastVisible + overscan + 1);

  const rows: Array<{ item: T; index: number; key: string }> = [];
  for (let index = first; index < last; index += 1) {
    const item = items[index];
    if (item === undefined) {
      continue;
    }
    rows.push({ item, index, key: itemKey(item, index) });
  }

  return (
    <div
      ref={containerRef}
      className={className}
      data-testid={testId}
      data-total-items={items.length}
      data-visible-items={rows.length}
      style={{
        height: height ?? "100%",
        flex: height === undefined ? "1 1 auto" : "0 0 auto",
        minHeight: 0,
        overflowY: "auto",
        position: "relative",
      }}
      onScroll={onScroll}
    >
      <div style={{ height: totalHeight, position: "relative" }}>
        {rows.map(({ item, index, key }) => (
          <div
            key={key}
            data-index={index}
            style={{
              position: "absolute",
              top: offsets[index] ?? 0,
              left: 0,
              right: 0,
            }}
          >
            <MeasuredRow measureKey={key} onMeasure={onMeasure}>
              {renderItem(item, index)}
            </MeasuredRow>
          </div>
        ))}
      </div>
    </div>
  );
}
