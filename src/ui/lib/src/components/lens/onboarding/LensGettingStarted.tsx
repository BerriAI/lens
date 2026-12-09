"use client";

import { useRef } from "react";
import { Check, ShieldCheck } from "lucide-react";
import { Button } from "../../ui/button";
import type { LensReadiness } from "../hooks/useLensReadiness";
import { LensIntroduction } from "./LensIntroduction";
import { OnboardingSetup } from "./OnboardingSetup";
import { useLensHost } from "../../../host/LensHost";

const PREREQUISITES = [
  { title: "LiteLLM gateway", detail: "Access to its configuration" },
  { title: "Trace storage", detail: "Included, or use your own ClickHouse" },
  { title: "Docker or Kubernetes", detail: "Use your existing deployment" },
] as const;

export interface LensGettingStartedProps {
  readonly state: LensReadiness;
  readonly onStart: () => void;
  readonly onExit: () => void;
}

export function LensGettingStarted({ state, onStart, onExit }: LensGettingStartedProps) {
  const setupRef = useRef<HTMLElement>(null);
  const start = () => {
    onStart();
    setupRef.current?.scrollIntoView({ block: "start" });
    setupRef.current?.focus({ preventScroll: true });
  };
  return (
    <section aria-label="Get started with Lens" className="@container mx-auto w-full max-w-7xl space-y-6">
      <LensIntroduction onStart={start} />
      <div className="grid items-start gap-6 @3xl:grid-cols-[minmax(0,1fr)_280px] @3xl:gap-8">
        <OnboardingSetup
          ref={setupRef}
          tabIndex={-1}
          state={state}
          tracingOnly
          onFocusCapture={onStart}
          action={
            state.tracesReady && (
              <Button variant="outline" size="sm" onClick={onExit}>
                View traces
              </Button>
            )
          }
        />
        <Prerequisites />
      </div>
    </section>
  );
}

function Prerequisites() {
  const host = useLensHost();
  const standalone = host.surface === "standalone";
  const prerequisites = standalone
    ? [
        {
          title: "Lens and ClickHouse",
          detail: "Included in your Lens deployment",
        },
        {
          title: "An agent to observe",
          detail: "Keep its existing model and provider",
        },
      ]
    : PREREQUISITES;
  return (
    <aside className="rounded-xl border bg-card p-6" aria-labelledby="lens-prerequisites">
      <h2 id="lens-prerequisites" className="lens-section-label">
        Before you start
      </h2>
      <ul className="mt-5 space-y-5 text-sm">
        {prerequisites.map((item) => (
          <li key={item.title} className="flex gap-3">
            <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div>
              <p className="font-medium">{item.title}</p>
              <p className="mt-1 leading-5 text-muted-foreground">{item.detail}</p>
            </div>
          </li>
        ))}
      </ul>
      <div className="mt-5 flex gap-2 border-t pt-5 text-xs leading-5 text-muted-foreground">
        <ShieldCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <p>Your infrastructure stores the traces. Selected trace content is sent to your selected model provider.</p>
      </div>
    </aside>
  );
}
