# Contributing to Mashi

感谢你关注并为 **Mashi** 贡献代码或建议！

## 本地开发流程

1. Fork 本仓库并创建功能分支：
   ```bash
   git checkout -b feat/your-feature
   ```
2. 复制环境变量模板并配置本地开发环境：
   ```bash
   cp .env.example .env
   ```
3. 启动本地开发：
   - 前端：`cd web && pnpm install && pnpm dev`
   - 后端：`cd backend && .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 18920`
   - 完整 macOS 桌面联调：`./start-dev.sh`

## 提交前检查清单

- **严禁提交敏感信息**：提交前请确认没有包含 `.env`、API Key、个人音频/录屏、本地绝对路径（如 `/Users/<yourname>`）或私人会议归档数据。
- **前端类型校验**：提交前运行 `cd web && pnpm build`，确保 TypeScript 编译 0 错误。
- **后端验证**：如有修改后端逻辑，请运行相关单元测试或启动本地服务回归关键 API。
- **Commit 风格**：推荐使用清晰前缀（`Feat:`、`Fix:`、`Polish:`、`Docs:`、`Refactor:`）。

## 问题反馈与建议

欢迎在 GitHub Issues 中反馈 Bug 或提出新想法，提交 Bug 时建议附上：
- macOS 版本与芯片型号（Apple Silicon / Intel）
- 使用的转录模式（仅本地 / 本地+云端 / 仅云端）
- 复现步骤与预期表现
