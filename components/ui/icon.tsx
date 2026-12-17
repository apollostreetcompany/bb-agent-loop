import {
  experimental_Icon as HostIcon,
  type ExperimentalIconProps,
} from "@get-bb/plugin-sdk/app";
import type { ReactElement } from "react";

export type IconName = string;
export type IconProps = ExperimentalIconProps;
export const botIconName = "agent-loop/provider";

// BB's built-in name set varies by release. Keep our artwork identical in the
// plugin, the nav rail and the thread list, including on older hosts.
const glyphs: Record<IconName, ReactElement> = {
  Inbox: <path d="M2 13 5.5 5a2 2 0 0 1 1.8-1h9.4a2 2 0 0 1 1.8 1L22 13v5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM2 13h6l1.5 3h5l1.5-3h6" />,
  Activity: <path d="M2 12h5l3-9 4 18 3-9h5" />,
  Sparkles: <path d="M10 4c1.2 7 2 7.8 9 9-7 1.2-7.8 2-9 9-1.2-7-2-7.8-9-9 7-1.2 7.8-2 9-9ZM19 2v6m-3-3h6M4 3v3M2.5 4.5h3" />,
  MessagesSquare: <path d="M2 16V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6zM8 16v1a2 2 0 0 0 2 2h8l4 3V11a2 2 0 0 0-2-2h-1" />,
  MessageSquare: <path d="M3 21V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H7z" />,
  MessageCircle: <path d="M4 16.5a9.4 9.4 0 1 1 3.5 3.5L2 22z" />,
  Monitor: <><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M12 17v4M8 21h8" /></>,
  Tablet: <><rect x="4" y="2" width="16" height="20" rx="2.5" /><path d="M11 18.5h2" /></>,
  Smartphone: <><rect x="6" y="2" width="12" height="20" rx="2.5" /><path d="M11.5 18.5h1" /></>,
  MousePointer: <path d="m3 3 18 7-8 3-3 8zM13 13l8 8" />,
  MousePointer2: <path d="m3 3 18 7-7 2 6 6-2 2-6-6-2 7z" />,
  TrendingUp: <path d="m2 18 7-7 4 4 9-9m-7 0h7v7" />,
  Shield: <path d="M12 2c3 2 5 3 8 3v6c0 5-3.5 8.5-8 11-4.5-2.5-8-6-8-11V5c3 0 5-1 8-3Z" />,
  Signal: <path d="M3 20v-1m4.5 1v-5m4.5 5v-9m4.5 9V7M21 20V3" />,
  Code: <path d="m7 7-5 5 5 5M17 7l5 5-5 5M14 4l-4 16" />,
  Layers: <path d="m12 2 10 5-10 5L2 7zM2 12l10 5 10-5M2 17l10 5 10-5" />,
  Heart: <path d="M12 21 3.8 13a5.8 5.8 0 0 1 8.2-8 5.8 5.8 0 0 1 8.2 8Z" />,
  Star: <path d="m12 2 3.1 6.4 7 1-5 4.9 1.2 7-6.3-3.4-6.3 3.4 1.2-7-5-4.9 7-1z" />,
  Video: <><rect x="2" y="5" width="14" height="14" rx="2" /><path d="m16 10 6-4v12l-6-4" /></>,
  Play: <path d="M7 4.5v15l12.5-7.5z" />,
  Globe: <><circle cx="12" cy="12" r="10" /><ellipse cx="12" cy="12" rx="4" ry="10" /><path d="M2 12h20" /></>,
  PanelTop: <><rect x="2" y="3" width="20" height="18" rx="2" /><path d="M2 9h20" /></>,
  ArrowLeft: <path d="M20 12H4m7-7-7 7 7 7" />,
  ArrowRight: <path d="M4 12h16m-7-7 7 7-7 7" />,
  ArrowUpRight: <path d="M5 19 19 5M6 5h13v13" />,
  ChevronDown: <path d="m6 9 6 6 6-6" />,
  ChevronUp: <path d="m6 15 6-6 6 6" />,
  ChevronLeft: <path d="m15 6-6 6 6 6" />,
  ChevronRight: <path d="m9 6 6 6-6 6" />,
  Check: <path d="m4 12 5 5L20 6" />,
  X: <path d="M5 5l14 14M5 19 19 5" />,
  Search: <><circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5" /></>,
  MoreHorizontal: <><circle cx="5" cy="12" r=".7" /><circle cx="12" cy="12" r=".7" /><circle cx="19" cy="12" r=".7" /></>,
  Maximize2: <path d="M14 3h7v7m0-7-7 7M3 14v7h7m-7 0 7-7" />,
  Loader: <path d="M12 2v4m7-1-3 3m6 4h-4m1 7-3-3m-4 6v-4m-7 1 3-3m-6-4h4M5 5l3 3" />,
  Clock: <><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></>,
  ThumbsUp: <path d="M7 10H3v11h4zm0 0c3-2 4-5 4-8 3 0 4 2 3 7h5a2 2 0 0 1 2 2.5l-1.5 8a2 2 0 0 1-2 1.5H7" />,
  Reply: <path d="m10 5-7 6 7 6v-4c6 0 9 2 11 6 0-7-3-10-11-10z" />,
  Undo2: <path d="M4 4v7h7M4 11l4-4a7.5 7.5 0 1 1 5.3 12.8H10" />,
  ImageOff: <path d="M2 2l20 20M3 7v12a2 2 0 0 0 2 2h12M7 3h12a2 2 0 0 1 2 2v12M3 17l5-5 9 9M15 11l2-2 4 4" />,
  GitCompare: <>
    <circle cx="6" cy="5" r="2.5" /><circle cx="18" cy="19" r="2.5" />
    <path d="M6 7.5V15a4 4 0 0 0 4 4h2m-2-2 2 2-2 2M18 16.5V9a4 4 0 0 0-4-4h-2m2-2-2 2 2 2" />
  </>,
  FileText: <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM13 2v7h7M8 13h8m-8 4h5" />,
  Bot: <><rect x="4" y="7" width="16" height="13" rx="3" /><path d="M12 7V3H9M4 13H2m18 0h2M9 12v3m6-3v3" /></>,
  Pencil: <><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /><path d="m15 5 4 4" /></>,
  Type: <path d="M4 7V4h16v3M9 20h6M12 4v16" />,
  Eraser: <path d="m7 21-4.3-4.3a2 2 0 0 1 0-2.8l9.9-9.9a2 2 0 0 1 2.8 0l5.3 5.3a2 2 0 0 1 0 2.8L13 20H7Zm4-14 6 6M22 21H7" />,
  Trash2: <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m5 5v6m4-6v6" />,
  ImagePlus: <><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7M16 5h6m-3-3v6m-14 9 5-5 8 8" /><circle cx="9" cy="9" r="1.5" /></>,
  Clipboard: <><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /></>,
};

export function Icon({ name, fallback = botIconName, ...props }: IconProps) {
  if (!Object.hasOwn(glyphs, name)) {
    return <HostIcon name={name} fallback={fallback} {...props} />;
  }
  const labelled = !!props["aria-label"];
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" focusable="false"
      role={labelled ? "img" : undefined} aria-hidden={labelled ? undefined : true} {...props}>
      {glyphs[name]}
    </svg>
  );
}
