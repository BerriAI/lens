"use client";

import { Fragment } from "react";
import {
  Activity,
  LayoutDashboard,
  BriefcaseBusiness,
  Lightbulb,
  Flag,
  Bell,
  Bot,
  ChartNoAxesColumn,
  Database,
  FileText,
  FlaskConical,
  Plug,
  Settings,
  ShieldCheck,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { requiresModels, setupHint } from "./company/modelSetup";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { cn } from "../../lib/cva.config";
import { TabsList, TabsTrigger } from "../ui/tabs";
import { useWorkerConnected } from "./hooks/useWorkerConnected";
import type { InvestigationActivity } from "./model/status";
import type { LensList } from "./model/types";
import type { LensTab } from "./route";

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

export const NAVIGATION_ITEMS = [
  { value: "traces", label: "Traces", icon: Activity, group: "" },
  { value: "agents", label: "Agents", icon: Bot, group: "" },
  { value: "findings", label: "Findings", icon: Sparkles, group: "Monitor" },
  { value: "alerts", label: "Alerts", icon: Bell, group: "Monitor" },
  {
    value: "profiles",
    label: "Profiles",
    icon: ChartNoAxesColumn,
    group: "Monitor",
  },
  { value: "reports", label: "Reports", icon: FileText, group: "Monitor" },
  { value: "datasets", label: "Datasets", icon: Database, group: "Improve" },
  { value: "evals", label: "Evals", icon: FlaskConical, group: "Improve" },
  {
    value: "optimizations",
    label: "Model optimizations",
    icon: ChartNoAxesColumn,
    group: "Improve",
  },
  { value: "connectors", label: "Connectors", icon: Plug, group: "Workspace" },
] as const;

export const COMPANY_ITEMS = [
  { value: "overview", label: "Overview", icon: LayoutDashboard, group: "", sub: false },
  { value: "approvals", label: "Approval Requests", icon: ShieldCheck, group: "Spend Management", sub: true },
  { value: "work", label: "Work", icon: BriefcaseBusiness, group: "Spend Management", sub: true },
  { value: "traces", label: "Traces", icon: Activity, group: "Observability", sub: false },
  { value: "insights", label: "Insights", icon: ChartNoAxesColumn, group: "Observability", sub: false },
  {
    value: "opportunities",
    label: "Potential Skills",
    icon: Lightbulb,
    group: "Observability",
    sub: false,
  },
  { value: "signals", label: "Signals", icon: Flag, group: "Observability", sub: false },
] as const;
export function visibleNavigationItems(
  canViewAlerts: boolean,
  company = false,
) {
  if (company) return COMPANY_ITEMS;
  return NAVIGATION_ITEMS.filter(
    ({ value }) => (value !== "alerts" && value !== "reports") || canViewAlerts,
  );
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
      {value === "settings" && !company && !connected && (
        <span
          aria-hidden="true"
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
      {items.map((nav, index) => {
        const { value, label, icon, group } = nav;
        const sub = "sub" in nav ? nav.sub : false;
        return (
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
        );
      })}
      {(workers || showSettings || company) &&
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
