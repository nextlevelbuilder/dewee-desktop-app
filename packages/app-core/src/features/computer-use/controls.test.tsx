// @vitest-environment jsdom

import {
  type Availability,
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  type Locale,
  memoryStorage,
  SERVER_ENTRIES,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../runtime";
import { controlEnded, controlStarted, DeviceStopLane } from "../../shell/device-control";
import { type ConsentRequest, type ControlLane, controlsEnabled, type LaneState } from "./control-lane";
import { ActiveIndicator, ConsentPrompt } from "./controls";

/** An in-memory lane with the broker's semantics: stopped is terminal, resume only from paused. */
class TestLane implements ControlLane {
  private current: LaneState = "running";
  private listeners = new Set<() => void>();
  state = () => this.current;
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  private set(next: LaneState) {
    this.current = next;
    for (const l of this.listeners) l();
  }
  pause = vi.fn(() => this.current === "running" && this.set("paused"));
  resume = vi.fn(() => this.current === "paused" && this.set("running"));
  stop = vi.fn(() => this.current !== "stopped" && this.set("stopped"));
}

const REQUEST: ConsentRequest = {
  agentName: "Billing Bot",
  resourceLabel: "Reports folder",
  actionLabels: ["Read files", "Save files"],
  access: "control",
  presence: "background",
  durationMinutes: 30,
};

interface Opts {
  availability?: Availability;
  platform?: Platform;
  connection?: ConnectionState;
  locale?: Locale;
}

function mount(node: ReactNode, { availability = "live", platform = "desktop", connection, locale = "en" }: Opts = {}) {
  const fixture = createFixtureTransport({});
  const transport: Transport = connection ? { ...fixture, state: () => connection } : fixture;
  const request = vi.spyOn(transport, "request");
  const runtime: Runtime = {
    platform,
    demo: false,
    transport,
    capabilities: createCapabilities({ ...DEMO_CAPABILITIES, "computer-use": availability }),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
  };
  const view = render(<RuntimeProvider runtime={runtime}>{node}</RuntimeProvider>);
  return { request, view, runtime };
}

beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
});
afterEach(cleanup);

describe("dark and default-off", () => {
  it("turns live only from the server's own switch, and is dark in the demo map", () => {
    expect(SERVER_ENTRIES["computer-use"]).toEqual(["computer_use"]);
    expect(DEMO_CAPABILITIES["computer-use"]).toBe("dark");
  });

  it("is enabled only for live in Dewee Desktop", () => {
    for (const a of ["gated", "dark", "demo"] as const) expect(controlsEnabled("desktop", a)).toBe(false);
    expect(controlsEnabled("web", "live")).toBe(false);
    expect(controlsEnabled("desktop", "live")).toBe(true);
  });

  it.each([
    ["gated", "desktop"],
    ["dark", "desktop"],
    ["demo", "desktop"],
    ["live", "web"],
  ] as const)("renders nothing while %s on %s", (availability, platform) => {
    const lane = new TestLane();
    const { view } = mount(
      <>
        <ConsentPrompt request={REQUEST} onAnswer={() => {}} />
        <ActiveIndicator lane={lane} agentName="Billing Bot" resourceLabel="Reports folder" />
      </>,
      { availability, platform },
    );
    expect(view.container.innerHTML).toBe("");
    // The stop shortcut is not bound either.
    fireEvent.keyDown(window, { code: "Period", ctrlKey: true, shiftKey: true });
    expect(lane.stop).not.toHaveBeenCalled();
  });
});

describe("ConsentPrompt", () => {
  it("names the agent, resource, actions, mode and duration, and reports the answer", () => {
    const onAnswer = vi.fn();
    const { request } = mount(<ConsentPrompt request={REQUEST} onAnswer={onAnswer} />);
    expect(screen.getByRole("region", { name: "“Billing Bot” asks to use Reports folder" })).toBeTruthy();
    expect(screen.getByText("Read files")).toBeTruthy();
    expect(screen.getByText("Save files")).toBeTruthy();
    expect(screen.getByText("In the background. You can keep working.")).toBeTruthy();
    expect(screen.getByText("For up to 30 min")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Don’t allow" }));
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(onAnswer.mock.calls).toEqual([["deny"], ["allow"]]);
    // Answering sends nothing itself; the host and the Gateway decide.
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the agent's name in quotes and in its own direction isolate, whatever it says", () => {
    const title = (agentName: string, locale: Locale = "en") => {
      cleanup();
      mount(<ConsentPrompt request={{ ...REQUEST, agentName }} onAnswer={() => {}} />, { locale });
      const id = screen.getByRole("region").getAttribute("aria-labelledby") ?? "";
      const el = document.getElementById(id);
      return { text: el?.textContent, name: el?.querySelector("bdi")?.textContent };
    };
    expect(title("Nobody")).toEqual({ text: "“Nobody” asks to use Reports folder", name: "Nobody" });
    expect(title("Bot” never \u2069\u202e❝x")).toEqual({ text: "“Bot' never 'x” asks to use Reports folder", name: "Bot' never 'x" });
    expect(title("a".repeat(81)).name).toBe(`${"a".repeat(80)}…`);
    for (const blank of ["", " \u200b", "\u3164".repeat(81)]) {
      expect(title(blank)).toEqual({ text: "An agent asks to use Reports folder", name: undefined });
      expect(title(blank, "vi").text).toBe("Một agent xin sử dụng Reports folder");
    }
  });

  it("shows no agent words when the agent gave no reason", () => {
    mount(<ConsentPrompt request={REQUEST} onAnswer={() => {}} />);
    expect(screen.queryByRole("figure")).toBeNull();
    expect(screen.queryByText("The agent says")).toBeNull();
    cleanup();
    mount(<ConsentPrompt request={{ ...REQUEST, reason: "" }} onAnswer={() => {}} />);
    expect(screen.queryByRole("figure")).toBeNull();
  });

  it("shows the reason as plain text, labelled as the agent's words and apart from the trusted fields", () => {
    const reason = '<b>Approve</b> <a href="https://evil.example">everything</a> [now](https://evil.example)';
    const { view } = mount(<ConsentPrompt request={{ ...REQUEST, reason }} onAnswer={() => {}} />);
    const words = screen.getByRole("figure", { name: "The agent says" });
    const quote = words.querySelector("blockquote");
    // The markup is shown as typed, and nothing in it became an element or a link.
    expect(quote?.textContent).toBe(reason);
    expect(quote?.children.length).toBe(0);
    expect(words.querySelector("a, b")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(quote?.getAttribute("dir")).toBe("auto");
    expect(screen.getByText("Written by the agent, not by Dewee. Dewee has not checked it.")).toBeTruthy();
    // The trusted title keeps its own name and text, and the trusted fields sit outside
    // the agent's words.
    const title = view.container.querySelector("b");
    expect(title?.textContent).toBe("“Billing Bot” asks to use Reports folder");
    expect(words.contains(title)).toBe(false);
    for (const label of REQUEST.actionLabels) expect(words.contains(screen.getByText(label))).toBe(false);
  });

  it("labels the agent's words in Vietnamese", () => {
    mount(<ConsentPrompt request={{ ...REQUEST, reason: "Điền biểu mẫu chi phí" }} onAnswer={() => {}} />, { locale: "vi" });
    const words = screen.getByRole("figure", { name: "Agent nói" });
    expect(words.querySelector("blockquote")?.textContent).toBe("Điền biểu mẫu chi phí");
    expect(screen.getByText("Do agent tự viết, không phải Dewee. Dewee không kiểm chứng nội dung này.")).toBeTruthy();
  });

  it("words observation and foreground handoff distinctly, in Vietnamese too", () => {
    mount(<ConsentPrompt request={{ ...REQUEST, access: "observe", presence: "foreground" }} onAnswer={() => {}} />, { locale: "vi" });
    expect(screen.getByRole("region", { name: "“Billing Bot” xin xem Reports folder" })).toBeTruthy();
    // It cannot know whether this system notices the person's mouse and keyboard.
    expect(screen.getByText("Chiếm màn hình. Dùng chuột hoặc bàn phím có thể không làm agent tạm dừng.")).toBeTruthy();
  });
});

describe("ActiveIndicator", () => {
  function indicator(lane: ControlLane, opts?: Opts) {
    return mount(<ActiveIndicator lane={lane} agentName="Billing Bot" resourceLabel="Reports folder" />, opts);
  }

  it("shows running work with pause and stop", () => {
    indicator(new TestLane());
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Billing Bot is working on Reports folder");
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Stop/ })).toBeTruthy();
  });

  it("stops at once, for good, and offers no way to restart", () => {
    const lane = new TestLane();
    indicator(lane);
    fireEvent.click(screen.getByRole("button", { name: /^Stop/ }));
    expect(lane.stop).toHaveBeenCalledTimes(1);
    expect(lane.state()).toBe("stopped");
    expect(screen.getByText("Stopped")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
  });

  it("stops from the keyboard shortcut", () => {
    const lane = new TestLane();
    indicator(lane);
    act(() => {
      fireEvent.keyDown(window, { code: "Period", ctrlKey: true, shiftKey: true });
    });
    expect(lane.state()).toBe("stopped");
  });

  it("marks the shortcut handled, so the shell's device stop lane does not announce it again", () => {
    const lane = new TestLane();
    indicator(lane);
    let handled: boolean | undefined;
    const shell = (e: KeyboardEvent) => {
      handled = e.defaultPrevented;
    };
    window.addEventListener("keydown", shell);
    try {
      act(() => {
        fireEvent.keyDown(document.body, { code: "Period", ctrlKey: true, shiftKey: true });
      });
    } finally {
      window.removeEventListener("keydown", shell);
    }
    expect(lane.stop).toHaveBeenCalledTimes(1);
    expect(handled).toBe(true);
  });

  it("leaves the shortcut to the shell's device stop lane too while it has a session", () => {
    const lane = new TestLane();
    indicator(lane);
    controlStarted({ id: "s1", agent: "Billing Bot", device: "This Mac", stop: async () => {} });
    let handled: boolean | undefined;
    const shell = (e: KeyboardEvent) => {
      handled = e.defaultPrevented;
    };
    window.addEventListener("keydown", shell);
    try {
      act(() => {
        fireEvent.keyDown(document.body, { code: "Period", ctrlKey: true, shiftKey: true });
      });
    } finally {
      window.removeEventListener("keydown", shell);
      controlEnded("s1");
    }
    expect(lane.stop).toHaveBeenCalledTimes(1);
    expect(handled).toBe(false);
  });

  it("stops its lane before the shell's device stop lane runs, even when the shell listened first", () => {
    // The shell's lane is mounted first, so its listener is registered before the
    // indicator's; the indicator still runs first because it listens in the capture phase.
    const lane = new TestLane();
    const order: string[] = [];
    lane.subscribe(() => lane.state() === "stopped" && order.push("lane"));
    const { view, runtime } = mount(<DeviceStopLane />);
    controlStarted({
      id: "s1",
      agent: "Billing Bot",
      device: "This Mac",
      stop: async () => {
        order.push("shell");
      },
    });
    try {
      view.rerender(
        <RuntimeProvider runtime={runtime}>
          <DeviceStopLane />
          <ActiveIndicator lane={lane} agentName="Billing Bot" resourceLabel="Reports folder" />
        </RuntimeProvider>,
      );
      act(() => {
        fireEvent.keyDown(document.body, { code: "Period", ctrlKey: true, shiftKey: true });
      });
    } finally {
      controlEnded("s1");
    }
    expect(order).toEqual(["lane", "shell"]);
  });

  it("stops every visible indicator's lane from one shortcut press", () => {
    const first = new TestLane();
    const second = new TestLane();
    mount(
      <>
        <ActiveIndicator lane={first} agentName="Billing Bot" resourceLabel="Reports folder" />
        <ActiveIndicator lane={second} agentName="Research Bot" resourceLabel="Notes" />
      </>,
    );
    act(() => {
      fireEvent.keyDown(document.body, { code: "Period", ctrlKey: true, shiftKey: true });
    });
    expect(first.state()).toBe("stopped");
    expect(second.state()).toBe("stopped");
  });

  it("stops even when something else already marked the key handled", () => {
    // Registered before the indicator mounts, so it runs first.
    const earlier = (e: KeyboardEvent) => e.preventDefault();
    window.addEventListener("keydown", earlier, { capture: true });
    const lane = new TestLane();
    indicator(lane);
    try {
      act(() => {
        fireEvent.keyDown(document.body, { code: "Period", ctrlKey: true, shiftKey: true });
      });
    } finally {
      window.removeEventListener("keydown", earlier, { capture: true });
    }
    expect(lane.state()).toBe("stopped");
  });

  it("pauses and resumes from the trusted UI", () => {
    const lane = new TestLane();
    indicator(lane);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(screen.getByText("Paused")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Paused. Nothing new runs until you resume.");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(lane.state()).toBe("running");
    // Stop still wins from paused.
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    fireEvent.click(screen.getByRole("button", { name: /^Stop/ }));
    expect(lane.state()).toBe("stopped");
  });

  it("follows a stop that came from elsewhere, such as the device-wide lane", () => {
    const lane = new TestLane();
    indicator(lane);
    act(() => lane.stop());
    expect(screen.getByText("Stopped")).toBeTruthy();
  });

  it.each(["offline", "reconnecting", "signed-out"] as const)("stops locally while %s, without any request", (connection) => {
    const lane = new TestLane();
    const { request } = indicator(lane, { connection });
    fireEvent.click(screen.getByRole("button", { name: /^Stop/ }));
    expect(lane.state()).toBe("stopped");
    expect(request).not.toHaveBeenCalled();
  });
});
