"use client";

import {
  createContext,
  useContext,
  type ComponentType,
  type ReactNode,
} from "react";
import type { LogEntry } from "../components/logs/types";
import type { GatewayAutorouters } from "./gatewayAutorouters";
import type { SignalGuardrails } from "./gatewayGuardrails";

export const STANDALONE_DOCS_URL =
  "https://github.com/BerriAI/lens/blob/main/deploy/lens/README.md";

export interface SpendLogLookup {
  readonly accessToken: string;
  readonly start_date: string;
  readonly end_date: string;
  readonly page: number;
  readonly page_size: number;
  readonly params: { readonly request_id: string };
}

export interface SpendLogDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly logEntry: LogEntry | null;
  readonly accessToken: string;
  readonly backTo: { readonly label: string; readonly icon: ReactNode };
}

export interface LensHost {
  readonly surface?: "standalone" | "embedded";
  readonly GatewaySetup?: ComponentType;
  readonly signalGuardrails?: SignalGuardrails;
  readonly autorouters?: GatewayAutorouters;
  readonly analysis?: "deployment";
  readonly endpointEvals?: boolean;
  readonly agentRegistration?: boolean;
  readonly gatewayFrameNavigation?: boolean;
  readonly navigation?: {
    readonly Container: ComponentType<{ readonly children: ReactNode }>;
    readonly collapsed: boolean;
    readonly onNavigate: () => void;
  };
  readonly user?: {
    readonly name: string;
    readonly role: string;
    readonly signOut: () => void;
  };
  readonly spendLogs?: {
    readonly lookup: (
      query: SpendLogLookup,
    ) => Promise<{ readonly data: readonly LogEntry[] }>;
    readonly Drawer: ComponentType<SpendLogDrawerProps>;
  };
}

const LensHostContext = createContext<LensHost>({});

export function LensHostProvider({
  host,
  children,
}: {
  host: LensHost;
  children: ReactNode;
}) {
  return (
    <LensHostContext.Provider value={host}>{children}</LensHostContext.Provider>
  );
}

export const useLensHost = (): LensHost => useContext(LensHostContext);
