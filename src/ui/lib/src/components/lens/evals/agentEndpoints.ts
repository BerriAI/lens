import { apiClient } from "../../../lib/http/requests";

export interface EndpointMapping {
  readonly input_pointer: string;
  readonly output_pointer: string;
  readonly include_request_id?: boolean;
}

export interface RegistrationRequest {
  readonly sample_input?: string;
  readonly url: string;
  readonly name?: string;
  readonly mapping?: EndpointMapping;
}

export interface EndpointChoice {
  readonly id: string;
  readonly name: string;
  readonly url?: string;
  readonly mapping?: EndpointMapping;
}

export interface RegisteredEndpoint extends EndpointChoice {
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
  readonly endpoints: readonly EndpointChoice[];
  readonly datasets: readonly TestDataset[];
  readonly suggested_url?: string;
  readonly supports_sample_config?: boolean;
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
  register: (accessToken: string, body: RegistrationRequest, key: string) =>
    apiClient.post<RegisteredEndpoint>(path, {
      accessToken,
      headers: { ...headers, "Idempotency-Key": key },
      body,
    }),
  run: (accessToken: string, id: string, dataset: TestDataset, key: string) =>
    apiClient.post<EndpointTestRun>(`${path}/${encodeURIComponent(id)}/test-runs`, {
      accessToken,
      headers: { ...headers, "Idempotency-Key": key },
      body: { dataset_id: dataset.id, revision: dataset.revision },
    }),
};
