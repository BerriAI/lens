"use client";

import { useRelativeRange } from "../../../shared/timeRange/useRelativeRange";

import { AgentTracesSection } from "./AgentTracesSection";
import { useTracesLive } from "../api";
import { LensPageHeader } from "../../ui/LensPageHeader";

export default function AgentTracesPage({
  accessToken,
  isActive = true,
  readOnly = false,
  canMintTracingKey = false,
  canViewFindings = true,
  onSetUpSignals,
  onConnectAgent,
}: {
  accessToken: string;
  isActive?: boolean;
  readOnly?: boolean;
  canMintTracingKey?: boolean;
  canViewFindings?: boolean;
  onSetUpSignals?: () => void;
  onConnectAgent?: () => void;
}) {
  const time = useRelativeRange(useTracesLive());
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <LensPageHeader
        page="traces"
        title="Traces"
        description="A trace records one agent run, including its prompts, replies, tool calls, cost and timing. Open a run to read the thread or inspect each step."
      />
      <AgentTracesSection
        accessToken={accessToken}
        isActive={isActive}
        range={time.range}
        readOnly={readOnly}
        canMintTracingKey={canMintTracingKey}
        canViewFindings={canViewFindings}
        onSetUpSignals={onSetUpSignals}
        onConnectAgent={onConnectAgent}
        timeControls={time}
      />
    </div>
  );
}
