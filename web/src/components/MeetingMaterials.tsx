import { useRef, useState } from 'react';
import { FileText, Upload, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { uploadReferenceDocViaBackend } from '../services/backendClient';
import { useMeetingStore } from '../store/useMeetingStore';
import { HelpTip } from './HelpTip';

const ACCEPTED = '.md,.markdown,.txt,.pdf,.docx,.csv,.json';
const MAX_BYTES = 15 * 1024 * 1024;

export function MeetingMaterials() {
  const { docs, terms, connected } = useMeetingStore(
    useShallow((s) => ({
      docs: s.docs,
      terms: s.glossary,
      connected: s.backendConnected,
    }))
  );
  const [words, setWords] = useState('');
  const [persistent, setPersistent] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [complete, setComplete] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const processing = useRef(false);
  const dragDepth = useRef(0);
  const picker = useRef<HTMLInputElement>(null);

  async function importFiles(files: File[]) {
    if (!files.length || processing.current) return;
    processing.current = true;
    setUploading(true);
    setComplete('');
    setErrors([]);
    const epoch = useMeetingStore.getState().meetingEpoch;
    let added = 0;
    const failed: string[] = [];
    try {
      for (const file of files) {
        try {
          if (file.size > MAX_BYTES) throw new Error('文件超过 15 MB');
          if (!/\.(md|markdown|txt|pdf|docx|csv|json)$/i.test(file.name)) throw new Error('文件格式不受支持');
          const textFile = /\.(txt|md|markdown|csv|json)$/i.test(file.name);
          if (!connected && !textFile) throw new Error('本地引擎离线，暂时只能导入纯文本文件');
          const parsed = connected ? await uploadReferenceDocViaBackend(file, AbortSignal.timeout(25_000)) : null;
          const content = parsed ? parsed.fullText : (await file.text()).slice(0, 120_000);
          if (!content.trim()) throw new Error('文件没有可读文本');
          const state = useMeetingStore.getState();
          if (state.meetingEpoch !== epoch) {
            failed.push('会议已切换，剩余文件未导入。');
            break;
          }
          state.addReferenceDoc(parsed?.title || file.name, content, 'reference_doc', persistent);
          added++;
        } catch (error) {
          failed.push(`${file.name}：${error instanceof Error ? error.message : '解析失败'}`);
        }
      }
      if (added) setComplete(`已导入 ${added} 份${persistent ? '常驻' : '本场'}参考文件。`);
      setErrors(failed);
    } finally {
      processing.current = false;
      setUploading(false);
    }
  }

  const sortedTerms = [...terms].sort((left, right) =>
    left.term.localeCompare(right.term, 'zh-Hans-CN-u-co-pinyin')
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 32 }}>
      {/* 热词：仅热词本身、按拼音排序、适用于所有会议 */}
      <section aria-labelledby="tape-terms-heading">
        <div className="tape-section-heading">
          <h3 id="tape-terms-heading">
            热词{terms.length > 0 && <span className="tape-count">{terms.length}</span>}
          </h3>
          <HelpTip label="热词说明">热词适用于所有会议，自动按拼音排序。支持逗号、顿号分隔批量添加。</HelpTip>
        </div>
        <form
          className="tape-hotword-form"
          onSubmit={(event) => {
            event.preventDefault();
            const termsToAdd = words
              .split(/[,，、\n]/)
              .map((word) => word.trim())
              .filter(Boolean);
            if (!termsToAdd.length) return;
            for (const word of termsToAdd) useMeetingStore.getState().addGlossaryTerm(word);
            setWords('');
          }}
        >
          <input
            aria-label="输入热词"
            className="tape-hotword-input"
            placeholder="输入人名、术语或项目代号，回车添加…"
            value={words}
            onChange={(event) => setWords(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) {
                if (event.key === 'Enter') event.preventDefault();
              }
            }}
          />
          <button type="submit" disabled={!words.trim()} className="tape-hotword-submit">
            添加
          </button>
        </form>
        {sortedTerms.length > 0 && (
          <ul className="tape-hotword-list">
            {sortedTerms.map((term) => (
              <li key={term.term}>
                <span>{term.term}</span>
                <button
                  type="button"
                  className="tape-icon-button"
                  aria-label={`删除热词 ${term.term}`}
                  onClick={() => useMeetingStore.getState().removeGlossaryTerm(term.term)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 参考文件：支持常驻 / 当前会议使用 */}
      <section aria-labelledby="tape-files-heading">
        <div className="tape-section-heading">
          <h3 id="tape-files-heading">
            参考文件{docs.length > 0 && <span className="tape-count">{docs.length}</span>}
          </h3>
          <HelpTip label="参考文件说明">支持 PDF、DOCX、TXT、Markdown、CSV、JSON，单份最大 15 MB，可直接拖拽上传。</HelpTip>
        </div>

        <div className="tape-settings-row">
          <span className="tape-settings-row-label">新上传文件范围</span>
          <div className="tape-settings-choice" role="group" aria-label="新上传文件使用范围">
            <button type="button" aria-pressed={!persistent} onClick={() => setPersistent(false)}>
              当前会议
            </button>
            <button type="button" aria-pressed={persistent} onClick={() => setPersistent(true)}>
              常驻所有会议
            </button>
          </div>
        </div>

        <input
          ref={picker}
          type="file"
          accept={ACCEPTED}
          multiple
          hidden
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            void importFiles(files);
          }}
        />

        <div
          data-dragging={dragging || undefined}
          style={{
            display: 'flex',
            flexDirection: 'column',
            background: dragging ? 'var(--accent-brick-soft)' : 'transparent',
          }}
          onDragEnter={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            dragDepth.current++;
            setDragging(true);
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = uploading ? 'none' : 'copy';
          }}
          onDragLeave={() => {
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (dragDepth.current === 0) setDragging(false);
          }}
          onDrop={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            dragDepth.current = 0;
            setDragging(false);
            void importFiles(Array.from(event.dataTransfer.files));
          }}
        >
          <button
            type="button"
            disabled={uploading}
            onClick={() => picker.current?.click()}
            className="tape-settings-upload-row"
          >
            <Upload size={14} strokeWidth={1.7} />
            <span>{uploading ? '正在导入…' : `上传${persistent ? '常驻' : '本场'}参考文件（支持拖拽）`}</span>
          </button>

          {docs.map((doc) => {
            const extension = doc.title.match(/\.([^.]+)$/)?.[1]?.toUpperCase();
            return (
              <div
                key={doc.id}
                className="tape-settings-doc-row"
              >
                <button
                  type="button"
                  onClick={() => useMeetingStore.getState().openDocPreview(doc.id)}
                  className="tape-settings-doc-btn"
                >
                  <FileText size={14} color="var(--ink-muted)" style={{ flex: 'none' }} />
                  <span title={doc.title} className="tape-settings-doc-title">
                    {doc.title}
                  </span>
                  <span className="tape-provider-tag">
                    {doc.persistent ? '常驻' : '本场'}
                    {extension ? ` · ${extension}` : ''}
                  </span>
                </button>
                <button
                  type="button"
                  className="tape-icon-button"
                  aria-label={`移除资料 ${doc.title}`}
                  title="移除资料"
                  onClick={() => useMeetingStore.getState().removeReferenceDoc(doc.id)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="tape-file-feedback" style={{ marginTop: 6 }}>
          {complete && (
            <span className="tape-file-announcement" role="status">
              {complete}
            </span>
          )}
          {errors.length > 0 && (
            <ul role="alert">
              {errors.map((error, index) => (
                <li key={index}>{error}</li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
