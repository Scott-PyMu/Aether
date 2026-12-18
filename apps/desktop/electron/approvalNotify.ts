/**
 * 后台工作流审批的 OS 通知节流器（ADR-047 T3-4/T4-4）。
 *
 * - 同一 3 秒窗口内最多一条通知；
 * - 主窗口已聚焦时不打扰；
 * - 点击通知聚焦窗口，并由 main 向 renderer 派发 `aether:approval-open`。
 *
 * Electron `Notification` 由调用方注入，便于单元测试与无桌面环境降级。
 */

export interface ApprovalNotificationHandle {
  show(): void;
}

export interface ApprovalNotifierOptions {
  /** 主窗口是否已聚焦。 */
  isFocused: () => boolean;
  /** 创建系统通知；不支持时返回 null（非致命）。 */
  create: (
    title: string,
    body: string,
    onClick: () => void,
  ) => ApprovalNotificationHandle | null;
  /** 点击通知后的定位动作。 */
  open: () => void;
  /** 聚合窗口，缺省 3 秒。 */
  windowMs?: number;
  /** 测试注入时钟。 */
  now?: () => number;
}

export interface ApprovalNoticeInput {
  count: number;
  /** 缺省标题：`Aether：待审批队列`。 */
  title?: string;
  /** 缺省正文：`有 N 项操作等待审批`。 */
  body?: string;
}

export interface ApprovalListLike {
  count?: unknown;
  tickets?: unknown;
}

/** 把 `approval_list_pending` 响应映射为通知文案（无票据返回 null）。 */
export function approvalNoticeFromList(
  result: ApprovalListLike | null,
): ApprovalNoticeInput | null {
  const tickets = Array.isArray(result?.tickets) ? result.tickets : [];
  const count =
    typeof result?.count === "number" ? result.count : tickets.length;
  if (count <= 0) {
    return null;
  }
  const names = [
    ...new Set(
      tickets.flatMap((ticket) => {
        if (ticket === null || typeof ticket !== "object") {
          return [];
        }
        const record = ticket as Record<string, unknown>;
        const name =
          typeof record.workflow_name === "string"
            ? record.workflow_name
            : typeof record.workflow_run_id === "string"
              ? record.workflow_run_id
              : "";
        return name.length > 0 ? [name] : [];
      }),
    ),
  ];
  if (names.length === 1) {
    return {
      count,
      title: `工作流「${names[0]}」有待审批`,
      body: `有 ${count} 项操作等待审批`,
    };
  }
  if (names.length > 1) {
    return {
      count,
      title: "Aether：工作流待审批",
      body: `${names.length} 个工作流共 ${count} 项操作等待审批`,
    };
  }
  return { count };
}

/** 创建通知节流器；返回的函数接收当前待审批数量或可定制文案。 */
export function createApprovalNotifier(
  options: ApprovalNotifierOptions,
): (notice: number | ApprovalNoticeInput) => void {
  const windowMs = options.windowMs ?? 3_000;
  const now = options.now ?? Date.now;
  let lastNoticeAt: number | null = null;

  return (notice: number | ApprovalNoticeInput): void => {
    const input =
      typeof notice === "number" ? { count: notice } : notice;
    if (!Number.isFinite(input.count) || input.count <= 0) {
      return;
    }
    if (options.isFocused()) {
      return;
    }
    const current = now();
    if (lastNoticeAt !== null && current - lastNoticeAt < windowMs) {
      return;
    }
    const notification = options.create(
      input.title ?? "Aether：待审批队列",
      input.body ?? `有 ${input.count} 项操作等待审批`,
      options.open,
    );
    if (notification === null) {
      return;
    }
    lastNoticeAt = current;
    try {
      notification.show();
    } catch {
      // OS 通知失败不阻塞审批队列；应用内角标仍为事实源。
    }
  };
}
