import type { SignalConfig } from "../../../model/types";
import { SignalGuardrailExport } from "../../../settings/signals/SignalGuardrailExports";
import type { SignalFlag } from "../../types";

export function TraceSignalGuardrail({ flag, config }: { flag: SignalFlag; config?: SignalConfig }) {
  if (!config || flag.answer) return null;
  const signal = config.signals?.find((definition) => definition.id === flag.signal_id);
  if (!signal) return null;
  return <SignalGuardrailExport key={signal.id} signal={signal} defaults={config} traceExample={flag.evidence ?? {}} />;
}
