## User Outcome / 用户结果

<!-- Refer to docs/product-design.md for UI changes. What problem does this solve? List all entry points and intentional differences. -->

- Normal flow and visible result / 正常操作与可见结果
- Edge cases (loading, error, retry, focus recovery) / 边界操作与可见结果（等待、失败、重试、焦点恢复）

## Ownership & Scope / 实现归属

<!-- Refer to docs/architecture.md for data or cross-layer changes. Summarize changed modules, state owners, stale-response handling, and rollback notes. -->

## Verification / 验收证据

<!-- Fill in actual results. Mark N/A with a reason if not applicable. Never paste real tokens or private user data. -->

- Commit SHA, OS & Node version, and `npm run verify:local` result / 最终提交、系统与 Node 版本、`npm run verify:local` 结果
- Test coverage (including negative/edge cases) / 测试与反例覆盖
- macOS packaging & isolated desktop smoke test (if applicable) / macOS 打包与隔离桌面冒烟（如适用）
- Known limitations or follow-up items / 未验证项与剩余风险

- [ ] Verified diff scope and privacy hygiene (no real credentials or personal identifiers) / 已核对提交范围与脱敏情况，无真实凭据和个人标识
