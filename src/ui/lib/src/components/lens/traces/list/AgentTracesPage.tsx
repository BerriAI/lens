"use client";

import { useRelativeRange } from "../../../shared/timeRange/useRelativeRange";

import { AgentTracesSection } from "./AgentTracesSection";
import { useTracesLive } from "../api";
import { LensPageHeader } from "../../ui/LensPageHeader";

import { DeleteTraces } from "./DeleteTraces";

export default function AgentTracesPage({
  accessToken,
  isActive = true,
  readOnly = false,
  canMintTracingKey = false,
  canDeleteTraces = false,
  companySignals,
  companyRange,
  canViewFindings = true,
  onSetUpSignals,
  onConnectAgent,
}: {
  accessToken: string;
  isActive?: boolean;
  readOnly?: boolean;
  canMintTracingKey?: boolean;
  canDeleteTraces?: boolean;
  companyRange?: import("../../../shared/timeRange/timeRange").RelativeRange;
  companySignals?: import("../../model/types").SignalConfig;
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
        actions={
          canDeleteTraces ? (
            <DeleteTraces key={accessToken} accessToken={accessToken} />
          ) : undefined
        }
        description="A trace records one agent run, including its prompts, replies, tool calls, cost and timing. Open a run to read the thread or inspect each step."
      />
      <AgentTracesSection
        accessToken={accessToken}
        isActive={isActive}
        range={companyRange ?? time.range}
        readOnly={readOnly}
        canMintTracingKey={canMintTracingKey}
        companySignals={companySignals}
        canViewFindings={canViewFindings}
        onSetUpSignals={onSetUpSignals}
        onConnectAgent={onConnectAgent}
        timeControls={companyRange ? undefined : time}
      />
    </div>
  );
}
