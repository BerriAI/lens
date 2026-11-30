import type * as Wire from "../../../lib/http/worker";
import type { components } from "../../../lib/http/schema";

export type Lens = components["schemas"]["Lens"];

export type Settings = components["schemas"]["LensSettings"] & Pick<Wire.LensSettings, "profile" | "signal_id">;

export type LensList = components["schemas"]["LensList"] & {
  investigator?: Wire.InvestigatorStatus | null;
};
export type InvestigatorStatus = Wire.InvestigatorStatus;
export type SignalConfig = components["schemas"]["SignalConfig"];
export type SignalOverview = Wire.SignalOverview;
export type AlertRuleConfig = Wire.AlertRuleConfig;
export type AlertRuleMatch = Wire.AlertRuleMatch;
export type AlertRuleOverview = Wire.AlertRuleOverview;
export type SignalAlertView = Wire.SignalAlertView;
export type SignalAlertRequest = Wire.SignalAlertRequest;
export type SignalAlertTest = Wire.SignalAlertTest;
export type Signal = NonNullable<SignalConfig["signals"]>[number];

export type Finding = components["schemas"]["Finding"];
export type FindingHistory = components["schemas"]["FindingFrequency"];

export type Sample = components["schemas"]["Sample"];

export type Job = components["schemas"]["Job"];

export type IssueBrief = Wire.IssueBrief;

export type ActivitySelection = Pick<Settings, "source"> &
  Partial<
    Pick<
      Settings,
      | "service"
      | "agent_name"
      | "profile"
      | "signal_id"
      | "filters"
      | "lookback_hours"
      | "sample_percent"
      | "sample_size"
      | "team_id"
      | "execution_ids"
    >
  >;

export type Worker = LensList["workers"][number];

export type Review = components["schemas"]["Review"];

export type InFlight = Wire.InFlight;

export type Activity = components["schemas"]["Activity"];

export type ToolCount = Wire.ToolCount;

export type ReviewVerdict = Wire.ReviewVerdict;

export interface RunWindow {
  agent_name?: string;
  start?: string;
  end?: string;
  lookback_hours?: number;
}

export interface AnalysisModelInfo {
  model_group: string;
  providers: string[];
  mode?: string | null;
  supported_openai_params?: string[] | null;
}

export interface GatewayStatus {
  supports_gateway_connect?: boolean;
  readonly configured: boolean;
  readonly connected: boolean;
  readonly login_connected?: boolean;
  readonly api_base: string | null;
  readonly analysis_models: number;
  readonly evaluation_models: number;
  readonly error: string | null;
  readonly last_refreshed: string | null;
}
