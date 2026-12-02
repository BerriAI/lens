import { apiClient } from "../../../lib/http/requests";

export interface RegisteredEndpoint {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly sample_input: string;
  readonly sample_output: string;
}

export interface TestDataset {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly cases: number;
}

export interface EndpointCatalog {
  readonly endpoints: readonly Pick<RegisteredEndpoint, "id" | "name">[];
  readonly datasets: readonly TestDataset[];
  readonly suggested_url?: string;
}

export interface EndpointTestRun {
  readonly agent: string;
  readonly eval: string;
  readonly run_id: string;
}

const path = "/lens/agent-endpoints";
const headers = { "X-Lens-Contract": "2" };

export const agentEndpoints = {
  list: (accessToken: string) => apiClient.get<EndpointCatalog>(path, { accessToken, headers }),
  register: (accessToken: string, url: string, key: string) =>
    apiClient.post<RegisteredEndpoint>(path, {
      accessToken,
      headers: { ...headers, "Idempotency-Key": key },
      body: { url },
    }),
  run: (accessToken: string, id: string, dataset: TestDataset, key: string) =>
    apiClient.post<EndpointTestRun>(`${path}/${encodeURIComponent(id)}/test-runs`, {
      accessToken,
      headers: { ...headers, "Idempotency-Key": key },
      body: { dataset_id: dataset.id, revision: dataset.revision },
    }),
};
