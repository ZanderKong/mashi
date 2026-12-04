const BACKEND = 'http://127.0.0.1:18920';

export type ModelKind = 'asr' | 'llm';
export type AsrStrategy = 'local' | 'cloud' | 'hybrid';
export interface ModelProfile {
  provider: string;
  model: string;
  baseUrl: string;
  keyConfigured: boolean;
  chunkSeconds: number;
}

export interface ModelConfig {
  asr: string;
  llm: string;
  asrStrategy: AsrStrategy;
  hybridCheckSeconds: number;
  cloudAsrProvider: string;
  asrProfiles: Record<string, ModelProfile>;
  llmProfiles: Record<string, ModelProfile>;
  enableCloudAsr: boolean;
  tasks: Record<string, string>;
}

export interface ModelEdit extends Omit<ModelProfile, 'keyConfigured'> {
  kind: ModelKind;
  apiKey?: string;
  clearKey?: boolean;
  enableCloudAsr?: boolean;
  activate?: boolean;
}

export interface ModelSelectionPayload {
  asr?: string;
  llm?: string;
  tasks?: Record<string, string>;
  asrStrategy?: AsrStrategy;
  hybridCheckSeconds?: number;
  cloudAsrProvider?: string;
}

async function request<T>(path: string, method = 'GET', data?: ModelEdit | ModelSelectionPayload): Promise<T> {
  const response = await fetch(BACKEND + path, {
    method,
    headers: data ? { 'Content-Type': 'application/json' } : undefined,
    body: data ? JSON.stringify(data) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(typeof result.detail === 'string' ? result.detail : '本地服务未能处理这次请求。');
  }
  return response.json();
}

export const getModelConfig = () => request<ModelConfig>('/api/models/config');
export const selectModelCombination = (choice: ModelSelectionPayload) => request<ModelConfig>('/api/models/selection', 'PUT', choice);
export const saveModelConfig = (edit: ModelEdit) => request<ModelConfig>('/api/models/config', 'PUT', edit);
export const testModelConfig = (edit: ModelEdit) => request<{ message: string; elapsedMs: number }>('/api/models/test', 'POST', edit);
export const getLocalModelStatus = () => request<{
  asrLoaded: boolean;
  qwenModelExists: boolean;
  nemotronModelExists: boolean;
  modelDir: string;
}>('/api/health');
