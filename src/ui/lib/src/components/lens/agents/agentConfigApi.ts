import { apiClient } from "../../../lib/http/requests";
import {
  detectedSchema, historySchema, modelsSchema, proposalSchema, revisionSchema, teamsSchema,
  type ImproveConfig, type Promotion, type SaveConfig,
} from "./agentConfig";

export function agentConfigApi(agent: string, team: string, accessToken: string) {
  const path = "/lens/admin/agents/config";
  const options = { accessToken, query: { agent, team } };
  return {
    teams: async () => teamsSchema.parse(await apiClient.get<unknown>(`${path}/teams`, options)),
    history: async () => historySchema.parse(await apiClient.get<unknown>(path, options)),
    revision: async (version: number) => revisionSchema.parse(await apiClient.get<unknown>(`${path}/versions/${version}`, options)),
    detect: async () => detectedSchema.parse(await apiClient.get<unknown>(`${path}/detected`, options)),
    save: async (body: SaveConfig) => revisionSchema.parse(await apiClient.post<unknown>(path, { ...options, body })),
    promote: async (body: Promotion) => historySchema.parse(await apiClient.put<unknown>(`${path}/labels`, { ...options, body })),
    models: async () => modelsSchema.parse(await apiClient.get<unknown>("/lens/admin/optimizations/models", { accessToken })).data,
    improve: async (body: ImproveConfig) =>
      proposalSchema.parse(await apiClient.post<unknown>(`${path}/improve`, { ...options, body, timeoutMs: 180_000 })),
  };
}
