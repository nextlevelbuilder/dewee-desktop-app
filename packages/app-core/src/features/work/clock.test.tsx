// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useIsPast } from "./clock";

function Probe({ at }: { at: Date | null }) {
  return <p>{useIsPast(at) ? "past" : "ahead"}</p>;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useIsPast", () => {
  it("updates when the moment passes, without user input", () => {
    render(<Probe at={new Date(Date.now() + 5_000)} />);
    expect(screen.getByText("ahead")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(screen.getByText("past")).toBeTruthy();
  });

  it("waits out an expiry beyond the longest timer delay", () => {
    const month = 31 * 24 * 60 * 60 * 1000;
    render(<Probe at={new Date(Date.now() + month)} />);
    act(() => {
      vi.advanceTimersByTime(2 ** 31 - 1);
    });
    expect(screen.getByText("ahead")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(month);
    });
    expect(screen.getByText("past")).toBeTruthy();
  });

  it("treats a missing time as never past", () => {
    render(<Probe at={null} />);
    expect(screen.getByText("ahead")).toBeTruthy();
  });
});
