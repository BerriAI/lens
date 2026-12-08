import { ProviderLogo } from "../../../molecules/models/ProviderLogo";
import type { TraceSummary } from "../types";
import { traceAgentNames } from "../utils";
import { SpanIcon } from "./SpanIcon";
import { useSpanProvider } from "./spanProvider";
import { FrameworkLogo, traceFramework } from "./TraceFramework";

const MARK = "size-3 shrink-0 object-contain grayscale opacity-70";
const FALLBACK_MARK =
  "grid size-3 shrink-0 place-items-center grayscale opacity-70 [&>span]:size-3";

export function TraceAgentModel({ run }: { run: TraceSummary }) {
  const framework = traceFramework(run);
  const agents = traceAgentNames(run).join(", ");
  const models = run.models ?? [];
  const model = models[0];
  const provider = useSpanProvider(model ?? null);
  const tool = framework?.codingTool
    ? framework.label
    : agents || framework?.label;
  const title = [
    ...new Set([agents, framework?.label, models.join(", ")].filter(Boolean)),
  ].join(", ");

  return (
    <div className="flex min-w-0 flex-col leading-tight" title={title}>
      {model && (
        <div className="flex min-w-0 items-center gap-1.5 text-foreground">
          {provider ? (
            <ProviderLogo provider={provider} className={MARK} />
          ) : (
            <span className={FALLBACK_MARK}>
              <SpanIcon type="llm" size="sm" />
            </span>
          )}
          <span className="truncate">
            {model}
            {models.length > 1 && ` +${models.length - 1}`}
          </span>
        </div>
      )}
      {(tool || !model) && (
        <div className="flex min-w-0 items-center gap-1.5">
          {framework ? (
            <FrameworkLogo framework={framework} className={MARK} />
          ) : (
            <span className={FALLBACK_MARK}>
              <SpanIcon type="agent" size="sm" />
            </span>
          )}
          <span
            className={
              model
                ? "truncate text-[11px] font-normal tracking-normal text-muted-foreground [font-kerning:normal]"
                : "truncate text-foreground"
            }
          >
            {tool || "-"}
          </span>
        </div>
      )}
    </div>
  );
}
