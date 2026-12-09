"use client";

import { Fragment } from "react";
import {
  Activity,
  LayoutDashboard,
  BriefcaseBusiness,
  Lightbulb,
  Flag,
  Bot,
  ChartNoAxesColumn,
  Database,
  FileText,
  FlaskConical,
  Plug,
  Settings,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { requiresModels, setupHint } from "./company/modelSetup";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { cn } from "../../lib/cva.config";
import { TabsList, TabsTrigger } from "../ui/tabs";
import { useWorkerConnected } from "./hooks/useWorkerConnected";
import type { InvestigationActivity } from "./model/status";
import type { LensList } from "./model/types";
import { LENS_TABS, tabsForView, type LensTab } from "./route";

interface LensTabsProps {
  readonly company?: boolean;
  readonly modelsLocked?: boolean;
  readonly showSettings?: boolean;
  readonly counts?: Partial<Record<LensTab, number>>;
  readonly activity: InvestigationActivity;
  readonly workers: LensList["workers"] | null;
  readonly onNavigate: (tab: LensTab) => void;
  readonly orientation: "horizontal" | "vertical";
  readonly collapsed?: boolean;
  readonly canViewAlerts: boolean;
  readonly canViewInvestigations: boolean;
}

const icons: Partial<Record<LensTab, LucideIcon>> = {
  overview: LayoutDashboard,
  approvals: ShieldCheck,
  traces: Activity,
  agents: Bot,
  alerts: Flag,
  prompts: FileText,
  datasets: Database,
  evals: FlaskConical,
  optimizations: ChartNoAxesColumn,
  work: BriefcaseBusiness,
  insights: ChartNoAxesColumn,
  opportunities: Lightbulb,
  signals: Flag,
  connectors: Plug,
};

const companyNavMeta: Partial<Record<LensTab, { group: string; sub: boolean }>> = {
  approvals: { group: "Spend Management", sub: true },
  work: { group: "Spend Management", sub: true },
  traces: { group: "Observability", sub: false },
  insights: { group: "Observability", sub: false },
  opportunities: { group: "Observability", sub: false },
  signals: { group: "Observability", sub: false },
};

export function visibleNavigationItems(canViewAlerts: boolean, company = false) {
  return tabsForView(company ? "executive" : "developer").flatMap((value) => {
    const icon = icons[value];
    if (!icon || ((value === "alerts" || value === "prompts") && !canViewAlerts)) return [];
    const meta = company ? companyNavMeta[value] : undefined;
    return [{ value, label: LENS_TABS[value], icon, group: meta?.group ?? "", sub: meta?.sub ?? false }];
  });
}

export function LensTabs({
  activity,
  workers,
  onNavigate,
  orientation,
  canViewAlerts,
  company,
  modelsLocked,
  showSettings,
  counts = {},
  collapsed = false,
}: LensTabsProps) {
  const connected = useWorkerConnected(workers);
  const vertical = orientation === "vertical";
  const items = visibleNavigationItems(canViewAlerts, company);
  const item = (
    value: LensTab,
    label: string,
    Icon: LucideIcon,
    status?: string,
    sub = false,
  ) => {
    const locked = modelsLocked && requiresModels(value);
    const trigger = <TabsTrigger
      key={value}
      value={value}
      aria-disabled={locked || undefined}
      title={locked ? setupHint : status ?? (collapsed ? label : undefined)}
      onClick={() => { if (!locked) onNavigate(value); }}
      aria-description={
        locked ? setupHint : value === "findings"
          ? [
              counts.findings ? `${counts.findings} unread findings` : null,
              activity !== "idle" ? `Analysis is ${activity}` : null,
            ]
              .filter(Boolean)
              .join(". ") || undefined
          : undefined
      }
      className={cn(
        "flex-none gap-2.5 text-[13px] font-medium text-muted-foreground data-active:text-foreground data-active:shadow-none",
        vertical
          ? "lens-nav-tab h-9 w-full justify-start rounded-md px-2.5 after:hidden data-active:bg-sidebar-accent data-active:text-sidebar-accent-foreground hover:bg-sidebar-accent/60"
          : "h-9 rounded-none px-2 after:inset-x-0 after:bottom-0 after:h-0.5",
        vertical && sub && !collapsed && "pl-5 text-[12.5px]",
        collapsed && "justify-center px-0",
        locked && "aria-disabled:pointer-events-auto cursor-default hover:bg-transparent",
        value === "settings" && vertical && "mt-auto",
      )}
    >
      {vertical && <Icon aria-hidden="true" className="size-4" />}
      <span className={cn(collapsed && "sr-only")}>{label}</span>
      {!!counts[value] && (
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex min-w-5 items-center justify-center rounded-full bg-primary/15 px-1 text-[11px] font-semibold tabular-nums text-primary",
            collapsed ? "absolute -right-1 -top-1 h-4" : "ml-auto h-5",
          )}
        >
          {counts[value]! > 9 ? "9+" : counts[value]}
        </span>
      )}
      {value === "findings" && !counts[value] && activity !== "idle" && (
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full bg-info motion-safe:animate-pulse",
            collapsed ? "absolute top-1.5 right-1.5" : "ml-auto",
          )}
        />
      )}
      {value === "settings" && status === "Configure analysis" && (
        <span
          role="img"
          aria-label="Analysis disconnected"
          className={cn(
            "size-1.5 shrink-0 rounded-full bg-warning",
            collapsed ? "absolute top-1.5 right-1.5" : "ml-auto",
          )}
        />
      )}
    </TabsTrigger>;
    return locked ? (
      <Tooltip key={value}>
        <TooltipTrigger render={trigger} />
        <TooltipContent side={vertical ? "right" : "bottom"}>{setupHint}</TooltipContent>
      </Tooltip>
    ) : trigger;
  };
  return (
    <TabsList
      aria-label="Lens"
      activateOnFocus={false}
      variant={vertical ? "default" : "line"}
      className={cn(
        "flex rounded-none bg-transparent p-0",
        vertical
          ? "h-auto! min-h-fit w-full flex-1 flex-col items-stretch justify-start gap-1"
          : "h-9 w-max justify-start gap-1",
      )}
    >
      {items.map(({ value, label, icon, group, sub }, index) => (
        <Fragment key={value}>
          {vertical && group && group !== items[index - 1]?.group && (
            <span
              className={cn(
                "px-2.5 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-[0.04em] text-muted-foreground/80 first:pt-0",
                collapsed && "mx-2 my-2 border-t border-sidebar-border p-0",
              )}
            >
              <span className={cn(collapsed && "sr-only")}>{group}</span>
            </span>
          )}
          {item(value, label, icon, undefined, sub)}
        </Fragment>
      ))}
      {tabsForView(company ? "executive" : "developer").includes("settings") &&
        (workers || showSettings || company) &&
        item(
          "settings",
          "Settings",
          Settings,
          workers && !company
            ? connected
              ? "Analysis configured"
              : "Configure analysis"
            : undefined,
        )}
    </TabsList>
  );
}
