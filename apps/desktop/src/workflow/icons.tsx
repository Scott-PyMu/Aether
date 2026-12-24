import type { SVGProps } from "react";

export type WfIconName =
  | "bot"
  | "trigger"
  | "condition"
  | "join"
  | "loop"
  | "approval"
  | "output"
  | "play"
  | "layout"
  | "plus"
  | "trash"
  | "search"
  | "chevronDown"
  | "chevronRight"
  | "close"
  | "edit"
  | "check"
  | "warning"
  | "error"
  | "zoomIn"
  | "zoomOut"
  | "fit"
  | "chat"
  | "settings"
  | "connect"
  | "link"
  | "file"
  | "clock"
  | "task"
  | "event"
  | "export"
  | "import"
  | "refresh"
  | "send"
  | "sparkle"
  | "lock"
  | "grip"
  | "workflow";

interface IconProps extends Omit<SVGProps<SVGSVGElement>, "name"> {
  name: WfIconName;
  size?: number;
}

export function WfIcon({ name, size = 16, ...rest }: IconProps) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    focusable: false,
    ...rest,
  };
  switch (name) {
    case "bot":
      return (
        <svg {...common}>
          <rect x="4" y="7" width="16" height="12" rx="4" />
          <path d="M12 3v4M9 13h.01M15 13h.01M9.5 16h5" />
        </svg>
      );
    case "trigger":
      return (
        <svg {...common}>
          <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
        </svg>
      );
    case "condition":
      return (
        <svg {...common}>
          <path d="M6 4v6a4 4 0 0 0 4 4h8" />
          <path d="M6 20v-6" />
          <path d="M15 11l3 3-3 3" />
          <circle cx="6" cy="20" r="1.2" />
          <circle cx="18" cy="14" r="1.2" />
        </svg>
      );
    case "join":
      return (
        <svg {...common}>
          <path d="M4 5v3a4 4 0 0 0 4 4h8a4 4 0 0 1 4 4v3" />
          <path d="M4 19v-3a4 4 0 0 1 4-4" />
          <path d="M17 16l3 3-3 3" />
        </svg>
      );
    case "loop":
      return (
        <svg {...common}>
          <path d="M17 2l3 3-3 3" />
          <path d="M4 11V9a4 4 0 0 1 4-4h12" />
          <path d="M7 22l-3-3 3-3" />
          <path d="M20 13v2a4 4 0 0 1-4 4H4" />
        </svg>
      );
    case "approval":
      return (
        <svg {...common}>
          <path d="M12 3l7 3v6c0 4.2-2.8 7.6-7 9-4.2-1.4-7-4.8-7-9V6l7-3z" />
          <path d="M8.5 12.2l2.4 2.4 4.6-4.8" />
        </svg>
      );
    case "output":
      return (
        <svg {...common}>
          <path d="M4 5h16v14H4z" />
          <path d="M8 12h8M12 8v8" />
        </svg>
      );
    case "play":
      return (
        <svg {...common} fill="currentColor" stroke="none">
          <path d="M8 5.5v13l10-6.5-10-6.5z" />
        </svg>
      );
    case "layout":
      return (
        <svg {...common}>
          <rect x="3" y="4" width="7" height="6" rx="1.5" />
          <rect x="14" y="4" width="7" height="6" rx="1.5" />
          <rect x="3" y="14" width="7" height="6" rx="1.5" />
          <rect x="14" y="14" width="7" height="6" rx="1.5" />
        </svg>
      );
    case "plus":
      return (
        <svg {...common}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case "trash":
      return (
        <svg {...common}>
          <path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5" />
        </svg>
      );
    case "search":
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-4-4" />
        </svg>
      );
    case "chevronDown":
      return (
        <svg {...common}>
          <path d="M6 9l6 6 6-6" />
        </svg>
      );
    case "chevronRight":
      return (
        <svg {...common}>
          <path d="M9 6l6 6-6 6" />
        </svg>
      );
    case "close":
      return (
        <svg {...common}>
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      );
    case "edit":
      return (
        <svg {...common}>
          <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z" />
          <path d="M13.5 6.5l4 4" />
        </svg>
      );
    case "check":
      return (
        <svg {...common}>
          <path d="M5 12.5l4.2 4L19 7" />
        </svg>
      );
    case "warning":
      return (
        <svg {...common}>
          <path d="M12 3l9.5 17H2.5L12 3z" />
          <path d="M12 9v5M12 17h.01" />
        </svg>
      );
    case "error":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v6M12 16.5h.01" />
        </svg>
      );
    case "zoomIn":
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-4-4M8 11h6M11 8v6" />
        </svg>
      );
    case "zoomOut":
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-4-4M8 11h6" />
        </svg>
      );
    case "fit":
      return (
        <svg {...common}>
          <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
        </svg>
      );
    case "chat":
      return (
        <svg {...common}>
          <path d="M4 5h16v11H9l-5 4V5z" />
          <path d="M8 10h8M8 13h5" />
        </svg>
      );
    case "settings":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M12 3v2M12 19v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M3 12h2M19 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      );
    case "connect":
    case "link":
      return (
        <svg {...common}>
          <path d="M10 14a4 4 0 0 0 5.7 0l2.6-2.6a4 4 0 0 0-5.7-5.7L11 7.3" />
          <path d="M14 10a4 4 0 0 0-5.7 0l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.6-1.6" />
        </svg>
      );
    case "file":
      return (
        <svg {...common}>
          <path d="M6 3h8l4 4v14H6V3z" />
          <path d="M14 3v4h4M9 13h6M9 17h6" />
        </svg>
      );
    case "clock":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5V12l3 2" />
        </svg>
      );
    case "task":
      return (
        <svg {...common}>
          <rect x="4" y="4" width="16" height="16" rx="3" />
          <path d="M8 10l2 2 4-4M8 16h8" />
        </svg>
      );
    case "event":
      return (
        <svg {...common}>
          <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
        </svg>
      );
    case "export":
      return (
        <svg {...common}>
          <path d="M12 3v12M8 7l4-4 4 4" />
          <path d="M5 14v6h14v-6" />
        </svg>
      );
    case "import":
      return (
        <svg {...common}>
          <path d="M12 15V3M8 11l4 4 4-4" />
          <path d="M5 14v6h14v-6" />
        </svg>
      );
    case "refresh":
      return (
        <svg {...common}>
          <path d="M20 11a8 8 0 0 0-14.7-3.8L4 9" />
          <path d="M4 4v5h5" />
          <path d="M4 13a8 8 0 0 0 14.7 3.8L20 15" />
          <path d="M20 20v-5h-5" />
        </svg>
      );
    case "send":
      return (
        <svg {...common}>
          <path d="M4 12l16-8-6 16-2.8-6.2L4 12z" />
        </svg>
      );
    case "sparkle":
      return (
        <svg {...common}>
          <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z" />
          <path d="M18 16l.8 2.2L21 19l-2.2.8L18 22l-.8-2.2L15 19l2.2-.8L18 16z" />
        </svg>
      );
    case "lock":
      return (
        <svg {...common}>
          <rect x="5" y="10" width="14" height="10" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
      );
    case "grip":
      return (
        <svg {...common} fill="currentColor" stroke="none">
          <circle cx="9" cy="6" r="1.2" />
          <circle cx="15" cy="6" r="1.2" />
          <circle cx="9" cy="12" r="1.2" />
          <circle cx="15" cy="12" r="1.2" />
          <circle cx="9" cy="18" r="1.2" />
          <circle cx="15" cy="18" r="1.2" />
        </svg>
      );
    case "workflow":
      return (
        <svg {...common}>
          <rect x="3" y="4" width="6.5" height="5" rx="1.6" />
          <rect x="14.5" y="15" width="6.5" height="5" rx="1.6" />
          <rect x="14.5" y="4" width="6.5" height="5" rx="1.6" />
          <path d="M9.5 6.5h5M6.25 9v7.5a3 3 0 0 0 3 3h5.25" />
        </svg>
      );
    default:
      return null;
  }
}

export function nodeTypeIcon(type: string): WfIconName {
  switch (type) {
    case "bot":
      return "bot";
    case "trigger":
      return "trigger";
    case "condition":
      return "condition";
    case "join":
      return "join";
    case "loop":
      return "loop";
    case "approval":
      return "approval";
    case "output":
      return "output";
    default:
      return "settings";
  }
}
