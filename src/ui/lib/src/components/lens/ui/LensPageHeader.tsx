import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CircleHelp } from "lucide-react";
import { buttonVariants } from "../../ui/button";
import { LENS_TABS, type LensTab } from "../route";

export const LensPageActionsContext = createContext<{
  readonly actionsTarget: HTMLDivElement | null;
  readonly tab: LensTab;
} | null>(null);

const PAGE_GUIDES: Partial<Record<LensTab, string>> = {
  findings: "findings",
  investigations: "investigations",
  signals: "signals",
  profiles: "profiles",
  datasets: "datasets",
  evals: "evals",
  optimizations: "model-optimizations",
};

export function LensPageHelp({ page }: { page: LensTab }) {
  const guide = PAGE_GUIDES[page];
  if (!guide) return null;
  return (
    <a
      className={buttonVariants({ variant: "ghost", size: "icon-sm" })}
      href={`https://docs.litellm.ai/docs/proxy/lens/${guide}`}
      target="_blank"
      rel="noreferrer"
      aria-label={`Read the ${LENS_TABS[page]} guide`}
      title={`Read the ${LENS_TABS[page]} guide`}
    >
      <CircleHelp aria-hidden />
    </a>
  );
}

export function LensPageHeader({
  title,
  description,
  actions,
  navigation,
  children,
  page,
  "aria-label": label,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly navigation?: ReactNode;
  readonly children?: ReactNode;
  readonly page?: LensTab;
  readonly "aria-label"?: string;
}) {
  const toolbar = useContext(LensPageActionsContext);
  if (page && toolbar) {
    return (
      <>
        <h2 className="sr-only">{title}</h2>
        {toolbar.actionsTarget && toolbar.tab === page && actions && createPortal(actions, toolbar.actionsTarget)}
      </>
    );
  }
  return (
    <header aria-label={label} className="lens-page-header">
      {navigation && <div className="min-w-0 text-xs text-muted-foreground">{navigation}</div>}
      <div className="min-w-0 flex-1 basis-48">
        <h2 className="lens-page-title flex flex-wrap items-center gap-2">{title}</h2>
        {description && <div className="mt-1 text-sm leading-5 text-muted-foreground">{description}</div>}
      </div>
      {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
      {children && <div className="min-w-0 basis-full">{children}</div>}
    </header>
  );
}
