import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, RefreshCw } from 'lucide-react';
import {
  AsrStrategy,
  getLocalModelStatus,
  getModelConfig,
  ModelConfig,
  ModelEdit,
  ModelKind,
  ModelSelectionPayload,
  saveModelConfig,
  selectModelCombination,
  testModelConfig,
} from '../services/modelSettings';
import { useMeetingStore } from '../store/useMeetingStore';
import { HelpTip } from './HelpTip';

export const MODEL_NAMES: Record<ModelKind, Record<string, string>> = {
  asr: { local: '本地 Qwen3-ASR + Nemotron', qwen: '阿里云千问 ASR', volc: '火山引擎豆包 2.0', gemini: 'Google Gemini ASR' },
  llm: { deepseek: 'DeepSeek', hunyuan: '腾讯混元', compatible: 'OpenAI 兼容接口', local: '本地兼容大语言模型', off: '关闭' },
};

type ProviderCatalogItem = {
  key: string;
  kind: ModelKind;
  provider: string;
  name: string;
  tag: string;
  tagKind: 'local-asr' | 'cloud-asr' | 'local-llm' | 'cloud-llm';
};

const PROVIDER_CATALOG: ProviderCatalogItem[] = [
  { key: 'asr/local', kind: 'asr', provider: 'local', name: '本地语音引擎（Qwen3-ASR + Nemotron）', tag: '本地转录', tagKind: 'local-asr' },
  { key: 'asr/volc', kind: 'asr', provider: 'volc', name: '火山引擎豆包 2.0', tag: '云端转录', tagKind: 'cloud-asr' },
  { key: 'asr/qwen', kind: 'asr', provider: 'qwen', name: '阿里云千问 ASR', tag: '云端转录', tagKind: 'cloud-asr' },
  { key: 'asr/gemini', kind: 'asr', provider: 'gemini', name: 'Google Gemini ASR', tag: '云端转录', tagKind: 'cloud-asr' },
  { key: 'llm/deepseek', kind: 'llm', provider: 'deepseek', name: 'DeepSeek', tag: '云端大模型', tagKind: 'cloud-llm' },
  { key: 'llm/hunyuan', kind: 'llm', provider: 'hunyuan', name: '腾讯混元', tag: '云端大模型', tagKind: 'cloud-llm' },
  { key: 'llm/compatible', kind: 'llm', provider: 'compatible', name: 'OpenAI 兼容接口', tag: '云端大模型', tagKind: 'cloud-llm' },
  { key: 'llm/local', kind: 'llm', provider: 'local', name: '本地兼容大语言模型', tag: '本地大模型', tagKind: 'local-llm' },
];

const STRATEGY_LABELS: Record<AsrStrategy, { title: string; desc: string }> = {
  local: { title: '仅本地', desc: '仅使用本地转录模型，完全离线' },
  cloud: { title: '仅云端', desc: '仅使用云端流式模型，长会议高精度' },
  hybrid: { title: '本地转录 + 云端检查', desc: '本地实时出字与分人，后台定期由云端模型复核纠偏' },
};

const HYBRID_INTERVALS = [
  { value: 30, label: '每 30 秒' },
  { value: 45, label: '每 45 秒' },
  { value: 60, label: '每 60 秒' },
  { value: 120, label: '每 2 分钟' },
];

async function applyCombination(choice: ModelSelectionPayload) {
  const config = await selectModelCombination(choice);
  const state = useMeetingStore.getState();
  const cloudProcessingEnabled =
    !state.privacy.offlineMode &&
    [config.llm, ...Object.values(config.tasks)].some((provider) => provider !== 'off' && provider !== 'local');
  state.updatePrivacy({ cloudProcessingEnabled });
  return config;
}

function asrSummaryLabel(config: ModelConfig): string {
  const cloudName = MODEL_NAMES.asr[config.cloudAsrProvider] ?? config.cloudAsrProvider;
  if (config.asrStrategy === 'hybrid') return `本地实时 + ${cloudName}（每 ${config.hybridCheckSeconds}s）`;
  if (config.asrStrategy === 'cloud') return cloudName;
  return MODEL_NAMES.asr.local;
}

function profileEdit(config: ModelConfig, kind: ModelKind, providerOverride?: string): ModelEdit {
  const provider = providerOverride ?? config[kind];
  const { model, baseUrl, chunkSeconds } = (kind === 'asr' ? config.asrProfiles : config.llmProfiles)[provider];
  return { kind, provider, model, baseUrl, chunkSeconds, enableCloudAsr: config.enableCloudAsr };
}

function isProviderAdded(
  item: ProviderCatalogItem,
  config: ModelConfig,
  localStatus?: Awaited<ReturnType<typeof getLocalModelStatus>>
): boolean {
  const profile = (item.kind === 'asr' ? config.asrProfiles : config.llmProfiles)[item.provider];
  if (!profile) return false;
  if (item.kind === 'asr' && item.provider === 'local') {
    return Boolean(localStatus?.qwenModelExists || localStatus?.asrLoaded || config.asr === 'local' || config.asrStrategy !== 'cloud');
  }
  if (item.kind === 'llm' && item.provider === 'local') {
    return Boolean(config.llm === 'local' || (profile.model && profile.keyConfigured));
  }
  return Boolean(profile.keyConfigured || config[item.kind] === item.provider);
}

/* 会前检查台使用：精简三档转录策略 + 连通检查 */
export function PreflightModels({ openAdvanced, settingsOpen }: { openAdvanced: () => void; settingsOpen: boolean }) {
  const connected = useMeetingStore((state) => state.backendConnected);
  const [config, setConfig] = useState<ModelConfig>();
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<string[]>([]);

  useEffect(() => {
    if (!connected || settingsOpen) return;
    let current = true;
    void getModelConfig()
      .then((next) => {
        if (current) setConfig(next);
      })
      .catch(() => {
        if (current) setStatus(['无法读取模型配置']);
      });
    return () => {
      current = false;
    };
  }, [connected, settingsOpen]);

  async function switchStrategy(nextStrategy: AsrStrategy) {
    if (!config || pending) return;
    setPending(true);
    setStatus([]);
    try {
      setConfig(
        await applyCombination({
          asrStrategy: nextStrategy,
          asr: nextStrategy === 'cloud' ? config.cloudAsrProvider : 'local',
          cloudAsrProvider: config.cloudAsrProvider,
          hybridCheckSeconds: config.hybridCheckSeconds,
          llm: config.llm,
          tasks: config.tasks,
        })
      );
    } catch (error) {
      setStatus([error instanceof Error ? error.message : '未能切换转录策略']);
    } finally {
      setPending(false);
    }
  }

  async function check() {
    if (!config) return;
    setPending(true);
    setStatus(['正在检查模型连通性…']);
    const checks: { label: string; edit: ModelEdit }[] = [];
    if (config.asrStrategy === 'local' || config.asrStrategy === 'hybrid') {
      checks.push({ label: '本地转录', edit: profileEdit(config, 'asr', 'local') });
    }
    if (config.asrStrategy === 'cloud' || config.asrStrategy === 'hybrid') {
      checks.push({ label: '云端转录', edit: profileEdit(config, 'asr', config.cloudAsrProvider) });
    }
    if (config.llm !== 'off') {
      checks.push({ label: '语言模型', edit: profileEdit(config, 'llm') });
    }
    const results = await Promise.allSettled(checks.map((item) => testModelConfig(item.edit)));
    setStatus(
      results.map(
        (result, index) =>
          `${checks[index].label} · ${
            result.status === 'fulfilled'
              ? result.value.message
              : result.reason instanceof Error
                ? result.reason.message
                : '连接失败'
          }`
      )
    );
    setPending(false);
  }

  return (
    <section className="tape-start-section" aria-labelledby="tape-start-models-title">
      <div className="tape-start-section-heading">
        <h2 id="tape-start-models-title">转录策略与模型</h2>
        <button type="button" className="tape-start-link" onClick={openAdvanced}>
          详细设置
        </button>
      </div>
      {config && (
        <>
          <div className="tape-start-row">
            <span>转录策略</span>
            <div className="tape-start-pills" role="radiogroup" aria-label="转录识别策略">
              {(['local', 'cloud', 'hybrid'] as AsrStrategy[]).map((strategy) => (
                <button
                  key={strategy}
                  type="button"
                  role="radio"
                  aria-checked={config.asrStrategy === strategy}
                  disabled={!connected || pending}
                  onClick={() => void switchStrategy(strategy)}
                >
                  {STRATEGY_LABELS[strategy].title}
                </button>
              ))}
            </div>
          </div>

          {config.asrStrategy !== 'local' && (
            <div className="tape-start-row">
              <span>{config.asrStrategy === 'hybrid' ? '云端检查模型' : '云端转录模型'}</span>
              <select
                className="tape-select"
                aria-label="云端转录模型"
                value={config.cloudAsrProvider}
                disabled={!connected || pending}
                style={{ maxWidth: 200 }}
                onChange={async (e) => {
                  const nextCloud = e.target.value;
                  setPending(true);
                  setStatus([]);
                  try {
                    setConfig(
                      await applyCombination({
                        asrStrategy: config.asrStrategy,
                        cloudAsrProvider: nextCloud,
                        asr: config.asrStrategy === 'cloud' ? nextCloud : 'local',
                        hybridCheckSeconds: config.hybridCheckSeconds,
                        llm: config.llm,
                        tasks: config.tasks,
                      })
                    );
                  } catch (err) {
                    setStatus([err instanceof Error ? err.message : '切换云端模型失败']);
                  } finally {
                    setPending(false);
                  }
                }}
              >
                {(['volc', 'qwen', 'gemini'] as const).map((id) => (
                  <option key={id} value={id}>
                    {MODEL_NAMES.asr[id]}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="tape-start-row">
            <span>大语言模型</span>
            <select
              className="tape-select"
              aria-label="大语言模型"
              value={config.llm}
              disabled={!connected || pending}
              style={{ maxWidth: 200 }}
              onChange={async (e) => {
                const nextLlm = e.target.value;
                setPending(true);
                setStatus([]);
                try {
                  setConfig(
                    await applyCombination({
                      asrStrategy: config.asrStrategy,
                      cloudAsrProvider: config.cloudAsrProvider,
                      asr: config.asr,
                      hybridCheckSeconds: config.hybridCheckSeconds,
                      llm: nextLlm,
                      tasks: config.tasks,
                    })
                  );
                } catch (err) {
                  setStatus([err instanceof Error ? err.message : '切换大语言模型失败']);
                } finally {
                  setPending(false);
                }
              }}
            >
              {(['deepseek', 'hunyuan', 'compatible', 'local', 'off'] as const).map((id) => (
                <option key={id} value={id}>
                  {MODEL_NAMES.llm[id]}
                </option>
              ))}
            </select>
          </div>
        </>
      )}

      <div className="tape-start-row">
        <span
          className="tape-start-row-meta"
          style={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {config ? `${asrSummaryLabel(config)} · ${MODEL_NAMES.llm[config.llm]}` : '等待本地引擎…'}
        </span>
        <button
          type="button"
          className="tape-start-ghost-btn"
          disabled={!connected || !config || pending}
          onClick={() => void check()}
        >
          <RefreshCw size={12} />
          检查连通
        </button>
      </div>
      {status.length > 0 && (
        <div className="tape-start-model-status" role="status">
          {status.map((message) => (
            <div key={message}>{message}</div>
          ))}
        </div>
      )}
    </section>
  );
}

/* 设置页 -> 模型与策略：严格单列（先已添加服务商列表含本地模型 + 添加服务商支持检测，后默认模型与转录策略） */
export function ModelSettingsPanel() {
  const [config, setConfig] = useState<ModelConfig>();
  const [localStatus, setLocalStatus] = useState<Awaited<ReturnType<typeof getLocalModelStatus>>>();
  const [error, setError] = useState('');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [addingMenuOpen, setAddingMenuOpen] = useState(false);
  const [manualAddedKeys, setManualAddedKeys] = useState<string[]>([]);
  const connected = useMeetingStore((s) => s.backendConnected);

  useEffect(() => {
    if (!connected) return;
    let disposed = false;
    Promise.all([getModelConfig(), getLocalModelStatus().catch(() => undefined)])
      .then(([cfg, loc]) => {
        if (!disposed) {
          setConfig(cfg);
          setLocalStatus(loc);
          setError('');
        }
      })
      .catch(() => {
        if (!disposed) setError('无法读取模型设置，请检查本地引擎。');
      });
    return () => {
      disposed = true;
    };
  }, [connected]);

  if (!config || !connected) {
    return (
      <div className="tape-settings-sections">
        <p className="tape-state-line" role="status">
          {error || '正在连接本地模型服务…'}
        </p>
      </div>
    );
  }

  const addedProviders = PROVIDER_CATALOG.filter(
    (item) => isProviderAdded(item, config, localStatus) || manualAddedKeys.includes(item.key)
  );
  const unaddedProviders = PROVIDER_CATALOG.filter(
    (item) => !addedProviders.some((added) => added.key === item.key)
  );

  return (
    <div className="tape-settings-sections">
      {/* 1. 已添加的服务商（含本地模型，以 Tag 区分类型，点击展开编辑与检测） */}
      <section>
        <div className="tape-section-heading">
          <h3>已添加的服务商</h3>
          {unaddedProviders.length > 0 && (
            <button
              type="button"
              className="tape-quiet-button tape-inline-icon"
              onClick={() => setAddingMenuOpen((v) => !v)}
            >
              <Plus size={13} />
              添加服务商
            </button>
          )}
        </div>

        {addingMenuOpen && unaddedProviders.length > 0 && (
          <div
            style={{
              padding: '8px 0 14px 14px',
              borderLeft: '1.5px solid var(--ink-primary)',
              marginBottom: 10,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div className="tape-settings-row-sub" style={{ marginBottom: 4 }}>
              选择要添加的服务商（含本地模型，配置后可立即检测）：
            </div>
            {unaddedProviders.map((item) => (
              <button
                key={item.key}
                type="button"
                className="tape-provider-summary"
                style={{ padding: '7px 0', borderBottom: '1px solid var(--border-hairline)' }}
                onClick={() => {
                  setManualAddedKeys((prev) => (prev.includes(item.key) ? prev : [...prev, item.key]));
                  setExpandedKey(item.key);
                  setAddingMenuOpen(false);
                }}
              >
                <span className="tape-provider-title-row">
                  <span className="tape-provider-name">{item.name}</span>
                  <span className="tape-provider-tag" data-kind={item.tagKind}>
                    {item.tag}
                  </span>
                </span>
                <Plus size={13} color="var(--ink-muted)" />
              </button>
            ))}
          </div>
        )}

        <div className="tape-provider-list">
          {addedProviders.map((item) => {
            const profile = (item.kind === 'asr' ? config.asrProfiles : config.llmProfiles)[item.provider];
            const isOpen = expandedKey === item.key;
            const statusText =
              item.key === 'asr/local'
                ? localStatus?.asrLoaded
                  ? '已加载'
                  : localStatus?.qwenModelExists && localStatus?.nemotronModelExists
                    ? '本地权重就绪'
                    : '权重未就绪'
                : item.key === 'llm/local'
                  ? profile.baseUrl || '本机接口'
                  : profile.keyConfigured
                    ? '已配置 Key'
                    : '待填写 Key';

            return (
              <div key={item.key} className="tape-provider-item">
                <button
                  type="button"
                  className="tape-provider-summary"
                  aria-expanded={isOpen}
                  onClick={() => setExpandedKey(isOpen ? null : item.key)}
                >
                  <div className="tape-provider-main">
                    <div className="tape-provider-title-row">
                      <span className="tape-provider-name">{item.name}</span>
                      <span className="tape-provider-tag" data-kind={item.tagKind}>
                        {item.tag}
                      </span>
                    </div>
                    <div className="tape-provider-meta">
                      {profile.model || '未指定模型'} · {statusText}
                    </div>
                  </div>
                  {isOpen ? (
                    <ChevronDown size={14} color="var(--ink-muted)" />
                  ) : (
                    <ChevronRight size={14} color="var(--ink-muted)" />
                  )}
                </button>
                {isOpen && (
                  <ProviderEditor
                    item={item}
                    config={config}
                    localStatus={localStatus}
                    onSaved={(nextCfg, nextLocal) => {
                      setConfig(nextCfg);
                      if (nextLocal) setLocalStatus(nextLocal);
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* 2. 模型策略（严格单列，明确区分默认云端/本地 LLM、默认本地/云端 ASR、转录策略） */}
      <section>
        <div className="tape-section-heading">
          <h3>模型策略</h3>
        </div>
        <ModelStrategySection
          config={config}
          localStatus={localStatus}
          onSave={setConfig}
        />
      </section>
    </div>
  );
}

function ProviderEditor({
  item,
  config,
  localStatus,
  onSaved,
}: {
  item: ProviderCatalogItem;
  config: ModelConfig;
  localStatus?: Awaited<ReturnType<typeof getLocalModelStatus>>;
  onSaved: (nextCfg: ModelConfig, nextLocal?: Awaited<ReturnType<typeof getLocalModelStatus>>) => void;
}) {
  const profile = (item.kind === 'asr' ? config.asrProfiles : config.llmProfiles)[item.provider];
  const [model, setModel] = useState(profile.model);
  const [url, setUrl] = useState(profile.baseUrl);
  const [key, setKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [chunk, setChunk] = useState(profile.chunkSeconds);
  const [allowAudio, setAllowAudio] = useState(
    item.kind === 'asr' && item.provider !== 'local' ? config.enableCloudAsr || profile.keyConfigured : false
  );
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();

  const sessionStatus = useMeetingStore((s) => s.sessionStatus);
  const locked = sessionStatus === 'recording' || sessionStatus === 'paused';
  const isLocalAsr = item.kind === 'asr' && item.provider === 'local';
  const showKey = !isLocalAsr;
  const showEndpoint = !isLocalAsr && !(item.kind === 'asr' && (item.provider === 'volc' || item.provider === 'gemini'));
  const keyConfigured = profile.keyConfigured && (!showEndpoint || profile.baseUrl === url.trim().replace(/\/+$/, ''));

  async function run(action: 'test' | 'save') {
    const edit: ModelEdit = {
      kind: item.kind,
      provider: item.provider,
      model,
      baseUrl: url,
      apiKey: key || undefined,
      clearKey,
      chunkSeconds: chunk,
      enableCloudAsr: item.kind === 'asr' && item.provider !== 'local' ? allowAudio : false,
      activate: false,
    };
    setPending(true);
    setNotice(undefined);
    try {
      if (action === 'test') {
        const res = await testModelConfig(edit);
        const nextLocal = isLocalAsr ? await getLocalModelStatus().catch(() => localStatus) : localStatus;
        if (nextLocal) onSaved(config, nextLocal);
        setNotice({ text: `${res.message}（${res.elapsedMs} ms）` });
      } else {
        const nextCfg = await saveModelConfig(edit);
        setKey('');
        setClearKey(false);
        onSaved(nextCfg);
        setNotice({ text: '服务商配置已保存' });
        useMeetingStore.getState().setToastMessage(`${item.name} 已保存`);
      }
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : '操作失败', error: true });
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      className="tape-provider-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (!pending && !locked) void run('save');
      }}
    >
      {isLocalAsr ? (
        <>
          <div className="tape-settings-row" style={{ minBlockSize: 38, paddingBlock: 6 }}>
            <span className="tape-settings-row-label">Qwen3-ASR 权重</span>
            <span className="tape-state-good" data-granted={Boolean(localStatus?.qwenModelExists)}>
              {localStatus?.qwenModelExists ? '已就绪' : '缺少权重'}
            </span>
          </div>
          <div className="tape-settings-row" style={{ minBlockSize: 38, paddingBlock: 6 }}>
            <span className="tape-settings-row-label">Nemotron 说话人分离权重</span>
            <span className="tape-state-good" data-granted={Boolean(localStatus?.nemotronModelExists)}>
              {localStatus?.nemotronModelExists ? '已就绪' : '缺少权重'}
            </span>
          </div>
        </>
      ) : (
        <>
          <label>
            {item.kind === 'asr' && item.provider === 'volc' ? '资源 ID' : '选用模型 ID'}
            <input
              className="tape-field"
              value={model}
              required
              maxLength={160}
              disabled={pending || locked}
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
          {showEndpoint && (
            <label>
              服务地址 (Base URL)
              <input
                className="tape-field"
                type="url"
                value={url}
                required
                maxLength={400}
                disabled={pending || locked}
                spellCheck={false}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          )}
          {showKey && (
            <label>
              API Key{keyConfigured && !clearKey ? '（已保存）' : ''}
              <input
                className="tape-field"
                type="password"
                autoComplete="off"
                value={key}
                maxLength={2048}
                disabled={pending || locked}
                placeholder={keyConfigured ? '留空保持已保存 Key' : '输入 API Key'}
                onChange={(e) => {
                  setKey(e.target.value);
                  setClearKey(false);
                }}
              />
            </label>
          )}
          {item.kind === 'asr' && (
            <>
              <div className="tape-settings-row" style={{ minBlockSize: 40, paddingBlock: 6 }}>
                <span className="tape-settings-row-label">切段上限</span>
                <div className="tape-swiss-presets" role="group" aria-label="切段上限">
                  {([4, 6, 10, 15] as const).map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      aria-pressed={chunk === sec}
                      disabled={pending || locked}
                      onClick={() => setChunk(sec)}
                    >
                      {sec}s
                    </button>
                  ))}
                </div>
              </div>
              <label className="tape-model-check">
                <input
                  type="checkbox"
                  checked={allowAudio}
                  required
                  disabled={pending || locked}
                  onChange={(e) => setAllowAudio(e.target.checked)}
                />
                允许将语音片段发送给该云端服务商
              </label>
            </>
          )}
        </>
      )}

      <div className="tape-provider-actions">
        <button
          type="button"
          className="tape-control-button"
          disabled={pending || locked}
          onClick={(e) => {
            if (isLocalAsr || e.currentTarget.form?.reportValidity()) void run('test');
          }}
        >
          {isLocalAsr ? '检测并加载本地模型' : '检测连接'}
        </button>
        {!isLocalAsr && (
          <button
            type="submit"
            className="tape-control-button tape-settings-primary"
            disabled={pending || locked}
          >
            保存服务商
          </button>
        )}
      </div>

      {locked && (
        <HelpTip label="录制中无法修改" warning>
          请在当前会议结束后修改服务商配置。
        </HelpTip>
      )}
      {notice && (
        <p role={notice.error ? 'alert' : 'status'} className={notice.error ? 'tape-settings-error' : 'tape-state-line'}>
          {notice.text}
        </p>
      )}
    </form>
  );
}

function ModelStrategySection({
  config,
  localStatus,
  onSave,
}: {
  config: ModelConfig;
  localStatus?: Awaited<ReturnType<typeof getLocalModelStatus>>;
  onSave: (value: ModelConfig) => void;
}) {
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [showRoutes, setShowRoutes] = useState(false);
  const locked = useMeetingStore((state) => state.sessionStatus === 'recording' || state.sessionStatus === 'paused');

  const routes = {
    translation: '实时翻译',
    questions: '划词问答',
    correction: '文稿纠错',
    board: '白板整理',
    prompt: '实时提词',
    review: '会后复核',
  };

  async function apply(payload: ModelSelectionPayload) {
    setSaving(true);
    setStatus('');
    setError('');
    try {
      onSave(
        await applyCombination({
          asr: payload.asr ?? config.asr,
          llm: payload.llm ?? config.llm,
          tasks: payload.tasks ?? config.tasks,
          asrStrategy: payload.asrStrategy ?? config.asrStrategy,
          hybridCheckSeconds: payload.hybridCheckSeconds ?? config.hybridCheckSeconds,
          cloudAsrProvider: payload.cloudAsrProvider ?? config.cloudAsrProvider,
        })
      );
      setStatus('策略已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '策略保存失败');
    } finally {
      setSaving(false);
    }
  }

  const cloudLlmProviders = (['deepseek', 'hunyuan', 'compatible'] as const).filter(
    (p) => config.llmProfiles[p]?.keyConfigured || config.llm === p
  );
  const cloudAsrProviders = (['volc', 'qwen', 'gemini'] as const).filter(
    (p) => config.asrProfiles[p]?.keyConfigured || config.cloudAsrProvider === p
  );
  const activeCloudLlm = ['deepseek', 'hunyuan', 'compatible'].includes(config.llm) ? config.llm : '';
  const localLlmProfile = config.llmProfiles.local;

  return (
    <div className="tape-settings-group">
      {/* 默认云端大语言模型 */}
      <div className="tape-settings-row">
        <span className="tape-settings-row-label">默认云端大语言模型</span>
        <select
          className="tape-select"
          aria-label="默认云端大语言模型"
          value={activeCloudLlm}
          disabled={saving || locked}
          onChange={(e) => {
            const next = e.target.value || 'off';
            void apply({ llm: next });
          }}
        >
          <option value="">不使用云端大模型</option>
          {(cloudLlmProviders.length ? cloudLlmProviders : (['deepseek', 'hunyuan', 'compatible'] as const)).map((id) => (
            <option key={id} value={id}>
              {MODEL_NAMES.llm[id]}（{config.llmProfiles[id]?.model || '未设置'}）
            </option>
          ))}
        </select>
      </div>

      {/* 默认本地大语言模型 */}
      <div className="tape-settings-row">
        <div className="tape-settings-row-text">
          <div className="tape-settings-row-label">默认本地大语言模型</div>
          <div className="tape-settings-row-sub">
            {localLlmProfile?.model || '未配置'} · {config.llm === 'local' ? '当前作为主模型' : '离线回退可用'}
          </div>
        </div>
        <button
          type="button"
          className="tape-quiet-button"
          disabled={saving || locked || config.llm === 'local'}
          onClick={() => void apply({ llm: 'local' })}
        >
          {config.llm === 'local' ? '当前使用中' : '设为默认主模型'}
        </button>
      </div>

      {/* 默认本地转录模型 */}
      <div className="tape-settings-row">
        <div className="tape-settings-row-text">
          <div className="tape-settings-row-label">默认本地转录模型</div>
          <div className="tape-settings-row-sub">Qwen3-ASR + Nemotron</div>
        </div>
        <span className="tape-state-good" data-granted={Boolean(localStatus?.qwenModelExists)}>
          {localStatus?.asrLoaded ? '已加载' : localStatus?.qwenModelExists ? '权重就绪' : '待检测'}
        </span>
      </div>

      {/* 默认云端转录模型 */}
      <div className="tape-settings-row">
        <span className="tape-settings-row-label">默认云端转录模型</span>
        <select
          className="tape-select"
          aria-label="默认云端转录模型"
          value={config.cloudAsrProvider}
          disabled={saving || locked}
          onChange={(e) => {
            const nextCloud = e.target.value;
            void apply({
              cloudAsrProvider: nextCloud,
              asr: config.asrStrategy === 'cloud' ? nextCloud : 'local',
            });
          }}
        >
          {(cloudAsrProviders.length ? cloudAsrProviders : (['volc', 'qwen', 'gemini'] as const)).map((id) => (
            <option key={id} value={id}>
              {MODEL_NAMES.asr[id]}
            </option>
          ))}
        </select>
      </div>

      {/* 转录策略（仅本地 / 仅云端 / 本地转录 + 云端检查） */}
      <div className="tape-settings-row">
        <div className="tape-settings-row-text">
          <div className="tape-settings-row-label">转录策略</div>
          <div className="tape-settings-row-sub">{STRATEGY_LABELS[config.asrStrategy]?.desc}</div>
        </div>
        <select
          className="tape-select"
          aria-label="转录策略"
          value={config.asrStrategy}
          disabled={saving || locked}
          onChange={(e) => {
            const nextStrategy = e.target.value as AsrStrategy;
            void apply({
              asrStrategy: nextStrategy,
              asr: nextStrategy === 'cloud' ? config.cloudAsrProvider : 'local',
            });
          }}
        >
          {(['local', 'cloud', 'hybrid'] as AsrStrategy[]).map((s) => (
            <option key={s} value={s}>
              {STRATEGY_LABELS[s].title}
            </option>
          ))}
        </select>
      </div>

      {/* 云端定期检查间隔（仅混合模式显示） */}
      {config.asrStrategy === 'hybrid' && (
        <div className="tape-settings-row">
          <span className="tape-settings-row-label">云端检查间隔</span>
          <select
            className="tape-select"
            aria-label="云端检查间隔"
            value={config.hybridCheckSeconds}
            disabled={saving || locked}
            onChange={(e) => void apply({ hybridCheckSeconds: Number(e.target.value) || 45 })}
          >
            {HYBRID_INTERVALS.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* 分环节精细指定模型 */}
      <div>
        <button
          type="button"
          className="tape-settings-collapse-trigger"
          aria-expanded={showRoutes}
          onClick={() => setShowRoutes((v) => !v)}
        >
          <span>按环节单独指定大语言模型</span>
          {showRoutes ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        {showRoutes && (
          <div className="tape-settings-collapse-body">
            {Object.entries(routes).map(([task, label]) => (
              <div key={task} className="tape-settings-row" style={{ minBlockSize: 42, paddingBlock: 6 }}>
                <span className="tape-settings-row-label">{label}</span>
                <select
                  className="tape-select"
                  value={config.tasks?.[task] ?? ''}
                  disabled={saving || locked}
                  onChange={(event) => {
                    const tasks = { ...config.tasks };
                    if (event.target.value) tasks[task] = event.target.value;
                    else delete tasks[task];
                    void apply({ tasks });
                  }}
                >
                  <option value="">跟随默认大模型</option>
                  {Object.entries(MODEL_NAMES.llm).map(([value, name]) => (
                    <option value={value} key={value}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
        )}
      </div>

      {status && (
        <p className="tape-state-line" style={{ color: 'var(--accent-sage)' }} role="status">
          {status}
        </p>
      )}
      {error && (
        <p className="tape-settings-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
