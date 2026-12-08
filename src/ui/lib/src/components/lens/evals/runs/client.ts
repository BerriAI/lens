import type { ApiClient } from "../../../../lib/http/client";

import type { EvalDefinition, EvalRun, EvalRunFilter, EvalSpec, RunCase, RunCaseSummary } from "./types";

export interface EvalEndpoint {
  readonly id: string;
  readonly label: string;
}

export interface EvalRunsApi {
  endpoints?(name: string): Promise<readonly EvalEndpoint[]>;
  invoke?(name: string, deployment: string, key: string): Promise<{ readonly run_id: string }>;
  runDemo?(name: string): Promise<void>;
  list(filter: EvalRunFilter): Promise<readonly EvalRun[]>;
  get(runId: string): Promise<EvalRun>;
  cancel?(runId: string): Promise<EvalRun>;
  cases(runId: string): Promise<readonly RunCaseSummary[]>;
  runCase(runId: string, caseId: string): Promise<RunCase>;
  evals(): Promise<readonly EvalDefinition[]>;
  evalDefinition(name: string): Promise<EvalDefinition>;
  saveEval(name: string, spec: EvalSpec): Promise<EvalDefinition>;
}

const CONTRACT = { "X-Lens-Contract": "1" };
const READ_CONTRACT = { "X-Lens-Contract": "2" };

const evalRunPath = (runId: string): string => `/lens/evals/runs/${encodeURIComponent(runId)}`;

export function liveEvalRunsApi(apiClient: ApiClient, accessToken: string): EvalRunsApi {
  const evalPath = (name: string) => `/lens/evals/${encodeURIComponent(name)}`;
  return {
    endpoints: (name) =>
      apiClient.get<EvalEndpoint[]>(`${evalPath(name)}/endpoints`, { accessToken, headers: READ_CONTRACT }),
    invoke: (name, deployment, key) =>
      apiClient.post(`${evalPath(name)}/invoke`, {
        accessToken, headers: { ...READ_CONTRACT, "Idempotency-Key": key }, body: { deployment },
      }),
    evals: () => apiClient.get<EvalDefinition[]>("/lens/evals", { accessToken, headers: READ_CONTRACT }),
    evalDefinition: (name) => apiClient.get<EvalDefinition>(evalPath(name), { accessToken, headers: READ_CONTRACT }),
    saveEval: (name, spec) =>
      apiClient.put<EvalDefinition>(evalPath(name), { accessToken, headers: spec.agent_io ? READ_CONTRACT : CONTRACT, body: spec }),
    list: (filter) =>
      apiClient.get<EvalRun[]>("/lens/evals/runs", {
        accessToken,
        headers: CONTRACT,
        query: { ...filter },
      }),
    get: (runId) =>
      apiClient.get<EvalRun>(evalRunPath(runId), {
        accessToken,
        headers: CONTRACT,
      }),
    cancel: (runId) =>
      apiClient.post<EvalRun>(`${evalRunPath(runId)}/cancel`, { accessToken, headers: CONTRACT }),
    cases: (runId) =>
      apiClient.get<readonly RunCaseSummary[]>(`${evalRunPath(runId)}/cases`, { accessToken, headers: READ_CONTRACT }),
    runCase: (runId, caseId) =>
      apiClient.get<RunCase>(`${evalRunPath(runId)}/cases/${encodeURIComponent(caseId)}`, {
        accessToken,
        headers: READ_CONTRACT,
      }),
  };
}
