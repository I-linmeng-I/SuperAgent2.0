# 附件与交接卡片

离线检查：先投递 MP4，再组装含本地 GIF、MP4、网络链接和表格的交接卡片。检查本地链接只显示文件名，网络链接和表格保留。

## 离线结果

2026-12-29，`npx vitest run tests/flows/notify-delivery.test.ts`，含 NOTIFY-05。检查范围止于通知层发给飞书适配器的参数。

```text
Test Files  1 passed (1)
	Tests  18 passed (18)
```

飞书实测：未验证。