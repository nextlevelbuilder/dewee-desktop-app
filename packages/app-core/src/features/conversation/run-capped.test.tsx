// @vitest-environment jsdom

import { createCapabilities } from "@dewee/core";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createTestRuntime, renderScreen } from "../start/test-runtime.test-utils";
import { MessageList } from "./message-list";

afterEach(cleanup);

it.each([
  ["live", "/usage"],
  ["gated", null],
] as const)("links to Usage from a capped answer only where Usage is %s", async (usage, href) => {
  const { runtime } = createTestRuntime({ demo: false, locale: "vi" });
  renderScreen(
    { ...runtime, capabilities: createCapabilities({ usage }, "gated") },
    <MessageList
      messages={[]}
      run={{ runId: "r1", status: "failed", text: "", thinking: false, tools: [], code: "usage_cap_exceeded" }}
      agentName="Scout"
      names={[]}
      handlers={{} as never}
      onDismissRun={() => {}}
      label="Conversation"
    />,
  );
  expect((await screen.findByRole("alert")).textContent).toContain("Đã chạm hạn mức chi tiêu nên Scout chưa hoàn thành câu trả lời.");
  expect(screen.queryByRole("link", { name: "Mở mục Sử dụng" })?.getAttribute("href") ?? null).toBe(href);
});
