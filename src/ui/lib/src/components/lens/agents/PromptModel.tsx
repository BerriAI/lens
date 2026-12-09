import { ProviderLogo } from "../../molecules/models/ProviderLogo";
import { useSpanProvider } from "../traces/ui/spanProvider";

export function PromptModel({ model, provider, logoOnly }: { model: string; provider?: string; logoOnly?: boolean }) {
  const detected = useSpanProvider(provider ? null : model);
  const resolved = provider ?? detected;
  return <span className="inline-flex min-w-0 items-center gap-2">
    {resolved && <ProviderLogo provider={resolved} className="size-4 shrink-0 object-contain" />}
    {!logoOnly && <span className="truncate" title={model}>{model}</span>}
  </span>;
}
