import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OverflowText } from "./overflow-text";
import { DemoBadge, ReasonButton, UiLocaleContext } from "./primitives";
import { Tabs } from "./tabs";

describe("DemoBadge", () => {
  it("defaults to English and follows the provided UI language", () => {
    expect(renderToStaticMarkup(<DemoBadge />)).toContain("DEMO DATA");
    const vi = renderToStaticMarkup(
      <UiLocaleContext.Provider value="vi">
        <DemoBadge />
      </UiLocaleContext.Provider>,
    );
    expect(vi).toContain("DỮ LIỆU MẪU");
    expect(vi).toContain('title="Dữ liệu doanh nghiệp mẫu cho bản xem trước này"');
  });

  it("keeps an explicit label", () => {
    expect(renderToStaticMarkup(<DemoBadge label="Sample" title="Fixture" />)).toBe('<span class="demo" title="Fixture">Sample</span>');
  });
});

describe("ReasonButton", () => {
  it("stays focusable, is marked disabled and is described by its reason", () => {
    const html = renderToStaticMarkup(<ReasonButton reason="Ask an owner to enable this">Invite</ReasonButton>);
    const describedBy = /aria-describedby="([^"]+)"/.exec(html)?.[1];
    expect(html).toContain('aria-disabled="true"');
    expect(html).not.toMatch(/\sdisabled=""/);
    expect(describedBy).toBeTruthy();
    expect(html).toContain(`id="${describedBy}" class="small muted">Ask an owner to enable this`);
  });

  it("can announce the reason without showing it", () => {
    expect(
      renderToStaticMarkup(
        <ReasonButton reason="Not yet" hideReason>
          Go
        </ReasonButton>,
      ),
    ).toContain('class="sr">Not yet');
  });
});

describe("Tabs markup", () => {
  it("puts only the selected tab in the Tab order and ties tabs to panels", () => {
    const html = renderToStaticMarkup(
      <Tabs
        label="Runs"
        idPrefix="runs"
        value="b"
        onChange={() => {}}
        tabs={[
          { id: "a", label: "All" },
          { id: "b", label: "Mine", badge: 2 },
        ]}
      />,
    );
    expect(html).toContain('role="tablist" aria-label="Runs"');
    expect(html).toContain('id="runs-tab-a" aria-selected="false" aria-controls="runs-panel-a" tabindex="-1"');
    expect(html).toContain('id="runs-tab-b" aria-selected="true" aria-controls="runs-panel-b" tabindex="0"');
    expect(html).toContain('<span class="tab-badge">2</span>');
  });
});

describe("OverflowText", () => {
  it("renders the text once, in a button out of the tab order until it is measured as cut off, with no popover", () => {
    expect(renderToStaticMarkup(<OverflowText text="# ops-đơn-hàng" className="x" />)).toBe(
      '<span class="ovt x"><button type="button" class="ovt-text" tabindex="-1"># ops-đơn-hàng</button></span>',
    );
  });
});
