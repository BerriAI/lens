import { apiClient } from "../../../lib/http/requests";
import {
  chatReplySchema, detectedSchema, historySchema, modelsSchema, promptListSchema, revisionSchema, teamsSchema,
  pickupSchema, trialResultSchema, type ChatRequest, type Config, type Promotion, type SaveConfig, type Trial,
} from "./agentConfig";

const path = "/lens/admin/agents/config";

export async function listPrompts(accessToken: string, agent?: string) {
  return promptListSchema.parse(await apiClient.get<unknown>(`${path}/list`, { accessToken, query: { agent } }));
}

export function agentConfigApi(agent: string | undefined, team: string | undefined, accessToken: string, name?: string) {
  const options = { accessToken, query: { agent, team, name } };
  return {
    teams: async () => teamsSchema.parse(await apiClient.get<unknown>(`${path}/teams`, options)),
    history: async () => historySchema.parse(await apiClient.get<unknown>(path, options)),
    revision: async (version: number) => revisionSchema.parse(await apiClient.get<unknown>(`${path}/versions/${version}`, options)),
    detect: async () => detectedSchema.parse(await apiClient.get<unknown>(`${path}/detected`, options)),
    save: async (body: SaveConfig) => revisionSchema.parse(await apiClient.post<unknown>(path, { ...options, body })),
    promote: async (body: Promotion) => historySchema.parse(await apiClient.put<unknown>(`${path}/labels`, { ...options, body })),
    approval: async (require_approval: boolean, cancel_request = false) => historySchema.parse(await apiClient.put<unknown>(`${path}/approval`, { ...options, body: { require_approval, cancel_request } })),
    pickup: async () => pickupSchema.parse(await apiClient.get<unknown>(`${path}/pickup`, options)),
    trial: async (body: Trial) => trialResultSchema.parse(await apiClient.post<unknown>(`${path}/try`, { ...options, body, timeoutMs: 180_000 })),
    review: async (body: Config) => apiClient.post<unknown>(`${path}/review`, { ...options, body }),
    models: async () => modelsSchema.parse(await apiClient.get<unknown>("/lens/admin/optimizations/models", { accessToken })).data,
    chat: async (body: ChatRequest) =>
      chatReplySchema.parse(await apiClient.post<unknown>(`${path}/chat`, { ...options, body, timeoutMs: 180_000 })),
  };
}
