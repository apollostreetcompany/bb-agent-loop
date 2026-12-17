// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Icon, type IconProps } from "../components/ui/icon";

const hostIcon = vi.hoisted(() => vi.fn((_props: IconProps) => null));
vi.mock("@get-bb/plugin-sdk/app", () => ({ experimental_Icon: hostIcon }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Loop artwork", () => {
  it("renders distinct monochrome SVGs for the full UI vocabulary even on a host with no matching icons", () => {
    const names = [
      "Inbox", "Activity", "Sparkles", "MessagesSquare", "MessageSquare", "MessageCircle",
      "Monitor", "Tablet", "Smartphone", "MousePointer", "MousePointer2", "TrendingUp", "Shield",
      "Signal", "Code", "Layers", "Heart", "Star", "Video", "Globe", "PanelTop", "ArrowLeft",
      "ArrowRight", "ArrowUpRight", "ChevronDown", "ChevronUp", "ChevronLeft", "ChevronRight",
      "Check", "X", "Search", "MoreHorizontal", "Maximize2", "Loader", "Clock", "ThumbsUp",
      "Reply", "Undo2", "ImageOff", "GitCompare", "FileText", "Bot",
      "Pencil", "Type", "Eraser", "Trash2", "ImagePlus", "Clipboard",
    ];
    const { container } = render(<>{names.map(name => <Icon key={name} name={name} />)}</>);
    expect(hostIcon).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
    const drawings = Array.from(container.querySelectorAll("svg"));
    expect(drawings).toHaveLength(names.length);
    expect(new Set(drawings.map(svg => svg.innerHTML)).size).toBe(names.length);
    drawings.forEach((svg, index) => {
      expect(svg.querySelector("path,rect,circle"), names[index]).toBeTruthy();
      for (const [key, value] of Object.entries({
        viewBox: "0 0 24 24", width: "16", height: "16", stroke: "currentColor",
        fill: "none", "stroke-linejoin": "round", "stroke-linecap": "round", "stroke-width": "1.75",
        "aria-hidden": "true",
      })) expect(svg.getAttribute(key), names[index]).toBe(value);
    });
  });

  it("exposes the urgent indicator to screen readers and accepts BB sizing and visibility overrides", () => {
    const { getByRole, rerender } = render(
      <Icon name="Signal" aria-label="Urgent" className="al-icon al-urgent" style={{ width: 14 }} />,
    );
    const indicator = getByRole("img", { name: "Urgent" });
    expect(indicator.getAttribute("class")).toBe("al-icon al-urgent");
    expect(indicator.style.width).toBe("14px");
    rerender(<Icon name="Signal" aria-hidden={false} />);
    expect(indicator.getAttribute("aria-hidden")).toBe("false");
  });

  it("delegates external artwork to BB with a registered fallback and respects an explicit override", () => {
    const { rerender } = render(<Icon name="external/logo" className="host-size" aria-label="Logo" />);
    expect(hostIcon.mock.calls[0][0]).toMatchObject({
      name: "external/logo", fallback: "agent-loop/provider", className: "host-size", "aria-label": "Logo",
    });
    rerender(<Icon name="external/logo" fallback="other/plugin" />);
    expect(hostIcon.mock.calls.at(-1)?.[0].fallback).toBe("other/plugin");
  });
});
