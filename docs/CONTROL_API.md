# Mashi 本机原子控制 API

Mashi 在本地后端（`http://127.0.0.1:18920`）开放了一套**仅限本机访问（localhost-only）**的原子控制接口，方便 AI Agent、自动化脚本或 MCP 服务在不依赖视觉识图的情况下，直接读取会议转录文稿、实时操作思维白板并触发应用动作。

## 安全说明

- **仅限本机访问**：所有 `/api/control/*` 接口默认只接受来自 `127.0.0.1` / `::1` 的请求，拒绝局域网或公网连接。
- **可选口令校验**：如在 `.env` 中设置了 `MASHI_CONTROL_TOKEN=your-secret`，调用时需附带请求头 `Authorization: Bearer <token>` 或 `X-Mashi-Token: <token>`。
- **实时联动**：Mashi 主窗口启动后会自动连入 `/ws/control`，所有白板增删改查与焦点动作会毫秒级反映到实时界面中。

## 接口一览

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/control/capabilities` | 获取所有原子控制接口与动作列表（自描述） |
| `GET` | `/api/control/state` | 读取当前会议状态、时长、节点数与面板开关状态 |
| `GET` | `/api/control/transcript` | 读取转录文稿与发言人（支持 `?limit=&since_ms=&search=`） |
| `GET` | `/api/control/board` | 读取完整思维白板（节点树、指向连线、贴纸配置） |
| `POST` | `/api/control/board/node` | 新增白板节点（`text`, `parentId`, `sticker`） |
| `PATCH` | `/api/control/board/node/{node_id}` | 修改节点文字、父节点层级、排序或贴纸 |
| `DELETE` | `/api/control/board/node/{node_id}` | 删除节点及其子树 |
| `POST` | `/api/control/board/edge` | 创建从节点 A 指向节点 B 的虚线关联连线 |
| `DELETE` | `/api/control/board/edge/{edge_id}` | 删除自定义连线 |
| `POST` | `/api/control/board/focus` | 定位并高亮指定白板节点或转录原话 |
| `POST` | `/api/control/session/action` | 执行原子 UI / 会话动作（见下方） |
| `POST` | `/api/control/export` | 导出当前会议为 `markdown` 或结构化 `json` |

### `POST /api/control/session/action` 支持的动作

- `set_title`（`{ "title": "..." }`）
- `open_prompt` / `close_prompt`
- `open_settings`（可选 `{ "tab": "permissions|appearance|assistance|models|data" }`）/ `close_settings`
- `add_hotword`（`{ "term": "...", "explanation": "...", "aliases": "..." }`）
- `add_reference_doc`（`{ "title": "...", "content": "..." }`）
- `rename_speaker`（`{ "speakerId": "...", "newName": "..." }`）
- `locate_segment`（`{ "segmentId": "..." }`）/ `clear_highlight`
- `undo` / `redo`

## 调用示例

```bash
# 1. 查看能力清单与连接状态
curl -s http://127.0.0.1:18920/api/control/capabilities

# 2. 读取当前白板结构
curl -s http://127.0.0.1:18920/api/control/board

# 3. 新增一个独立主题节点并打上「待办」贴纸
curl -s -X POST http://127.0.0.1:18920/api/control/board/node \
  -H "Content-Type: application/json" \
  -d '{"text":"下周发布时间表","parentId":null,"sticker":"todo"}'

# 4. 建立从节点 A 指向节点 B 的关联连线
curl -s -X POST http://127.0.0.1:18920/api/control/board/edge \
  -H "Content-Type: application/json" \
  -d '{"from":"card:c_1","to":"card:c_2","label":"依赖"}'

# 5. 打开快速提词浮窗
curl -s -X POST http://127.0.0.1:18920/api/control/session/action \
  -H "Content-Type: application/json" \
  -d '{"action":"open_prompt"}'

# 6. 导出当前会议 Markdown 纪要
curl -s -X POST http://127.0.0.1:18920/api/control/export \
  -H "Content-Type: application/json" \
  -d '{"format":"markdown"}'
```
