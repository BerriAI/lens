import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../ui/hover-card";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Inspector } from "./Inspector";

const ITEMS = [{ id: "trace-1" }] as const;

type TraceItem = (typeof ITEMS)[number];

interface RenderOptions {
  readonly fullScreen?: boolean;
  readonly onSelectedChange?: (item: TraceItem | null) => void;
}

function renderInspector({ fullScreen = false, onSelectedChange = vi.fn() }: RenderOptions = {}) {
  return render(
    <div>
      <button type="button">Outside target</button>
      <div data-sonner-toaster="">
        <span>Trace downloaded</span>
      </div>
      <Inspector.Root
        items={ITEMS}
        itemKey={(item) => item.id}
        selected={ITEMS[0]}
        onSelectedChange={onSelectedChange}
        noun="trace"
        storageKey="test.inspector.width"
        fullScreen={fullScreen}
      >
        <Inspector.Panel label="Trace details">
          {(item) => (
            <div>
              <span>Open {item.id}</span>
              <HoverCard defaultOpen>
                <HoverCardTrigger render={<button type="button">Span row</button>} />
                <HoverCardContent>Span hover card</HoverCardContent>
              </HoverCard>
              <Popover>
                <PopoverTrigger render={<button type="button">Open popover</button>} />
                <PopoverContent>Popover body</PopoverContent>
              </Popover>
            </div>
          )}
        </Inspector.Panel>
      </Inspector.Root>
    </div>,
  );
}

describe("Inspector.Panel click-outside", () => {
  it("stays open when clicking inside real portaled HoverCard, Popover, or toast", async () => {
    const user = userEvent.setup();
    const onSelectedChange = vi.fn();
    renderInspector({ onSelectedChange });

    await user.click(await screen.findByText("Span hover card"));
    await user.click(screen.getByRole("button", { name: "Open popover" }));
    await user.click(await screen.findByText("Popover body"));
    await user.click(screen.getByText("Trace downloaded"));

    expect(onSelectedChange).not.toHaveBeenCalled();
  });

  it("stays open in full-screen mode on outside click", async () => {
    const user = userEvent.setup();
    const onSelectedChange = vi.fn();
    renderInspector({ fullScreen: true, onSelectedChange });

    await user.click(screen.getByRole("button", { name: "Outside target" }));

    expect(onSelectedChange).not.toHaveBeenCalled();
  });

  it("closes when clicking outside in side-drawer mode", async () => {
    const user = userEvent.setup();
    const onSelectedChange = vi.fn();
    renderInspector({ fullScreen: false, onSelectedChange });

    await user.click(screen.getByRole("button", { name: "Outside target" }));

    expect(onSelectedChange).toHaveBeenCalledWith(null);
  });
});
