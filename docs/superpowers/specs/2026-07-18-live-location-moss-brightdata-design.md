# Greedy Trip 实时定位、Bright Data 推荐与 Moss 低延迟记忆设计

日期：2026-07-18

## 目标

让用户能够现场验证两个结果：

1. Moss 不拖慢访谈、反馈和推荐交互。
2. Bright Data 根据用户当前 GPS 位置持续采集真实周边地点，并提供数量和类别都足够丰富的推荐。

## 已确认的验收标准

### Bright Data

- 浏览器优先请求 GPS；用户拒绝或定位失败时允许手动输入地址。
- 搜索半径默认 2 公里。
- 丰富度目标为至少 20 个去重后的真实地点，覆盖至少 4 个业务类别。
- 页面在 5 秒内进入可交互状态，不等待 Bright Data discovery 完成。
- Bright Data 在后台完成实时采集后自动替换缓存候选。
- 行程进行且页面可见时，每 60 秒使用最新位置触发一次刷新。
- 同一用户最多存在一个在途采集任务；刷新期间收到的新位置只保留最新一份，上一轮完成后再处理。
- 未达到 20 个地点或 4 个类别时明确显示实际数量和“丰富度未达标”，不生成或伪造地点。

Bright Data 的 Google Maps location discovery 是异步工作流，完成时间由外部服务决定。5 秒指标约束的是页面响应和采集任务受理，不伪装为“20 个 live 地点已在 5 秒内完成”。

### Moss

- 访谈和反馈接口目标响应时间不超过 300ms。
- 语义召回最多等待 500ms。
- 超时时使用本地镜像记忆完成当前请求，Moss 云端写入和同步继续在后台运行。
- 界面展示 Moss 实际耗时、运行模式、待同步数量和本次应用的记忆。

## 当前问题

- 前端未调用浏览器 Geolocation API，行程位置写死为 Powell Station。
- `POST /api/start-trip` 不接收经纬度。
- Bright Data 默认单次只请求 10 条数据，且没有类别补齐、距离过滤或可靠去重。
- Bright Data 当前依赖未配置的 `BRIGHTDATA_COLLECTOR_ID`。
- Moss 的 `remember()` 会等待 SessionIndex 初始化和 `addDocs()`，导致访谈与反馈请求受网络延迟影响。
- Moss 首次加载、查询、写入和同步没有对用户响应路径设置独立截止时间。
- 页面没有展示定位精度、实时地点数、类别数、Provider 耗时和后台刷新状态。

## 方案选择

采用“自适应补齐 + 渐进式更新”：

1. 用 Bright Data 官方 Google Maps full-info 数据集按 GPS 位置发现周边地点。
2. 第一轮做综合地点发现。
3. 对结果进行规范化、2 公里距离过滤、稳定去重和业务分类。
4. 如果不足 20 个地点或不足 4 类，只补查缺失类别。
5. 后台任务完成后原子替换该用户的 live 候选快照。
6. 前端继续使用已有快照，不阻塞用户；新版本到达时更新候选池和验收面板。

默认 Google Maps 数据集 ID 为官方 `gd_m8ebnr0q2qlklc02fz`。允许通过环境变量覆盖。已有 Scraper Studio Collector 路径作为兼容回退，不再是 live 地点发现的必要条件。

## 组件设计

### 1. 浏览器定位控制器

职责：

- 包装 `navigator.geolocation.getCurrentPosition()`。
- 在行程开始时获取一次高精度位置。
- 行程进行且页面可见时，每 60 秒重新获取位置。
- GPS 失败时显示手动地址输入，不自动使用演示地址。
- 只在位置移动超过合理阈值或距上次受理已满 60 秒时提交刷新，避免无效调用。
- 页面离开、行程结束或不可见时停止定时器。

位置对象：

```json
{
  "latitude": 37.7749,
  "longitude": -122.4194,
  "accuracy": 25,
  "captured_at": "2026-07-18T21:00:00.000Z"
}
```

### 2. 位置刷新 API

扩展 `POST /api/start-trip`：

```json
{
  "user_id": "demo_user",
  "position": {
    "latitude": 37.7749,
    "longitude": -122.4194,
    "accuracy": 25
  },
  "radius": 2000
}
```

新增 `POST /api/location-refresh`：

- 校验纬度 `[-90, 90]`、经度 `[-180, 180]`、精度和半径。
- 受理最新位置并返回当前刷新状态，不等待 Bright Data 完成。
- 频率限制为每个用户最短 60 秒。
- 在途任务存在时返回 `queued_latest`，不创建并发任务。

新增 `GET /api/nearby-status`：

- 返回候选版本、刷新状态、实时地点数、类别数、最近成功时间、数据来源和耗时。
- 返回当前候选快照，供前端在后台任务完成后更新。
- 不返回任何 API Key。

### 3. Bright Data 地点采集器

首选路径：

- 官方 Google Maps full-info 数据集。
- location discovery 输入包含 `country`、`lat`、`long`、`zoom_level` 和 `keyword`。
- 异步触发并轮询结果；进程关闭时停止本地轮询。

自适应查询：

- 综合关键词：`things to do nearby`。
- 补齐关键词按缺失类别选择：`restaurants and cafes`、`art museums and galleries`、`landmarks and attractions`、`local hidden gems`、`technology experiences`。
- 总任务有明确上限，不无限补查。
- 每轮结果到达后立即合并；达到 20 个地点和 4 类后停止补查。

规范化：

- Provider 类别映射到 `food`、`art`、`landmark`、`hidden_gem`、`tech`。
- 使用 `place_id` 为第一去重键；缺少 ID 时使用标准化名称、地址和坐标复合键。
- 使用 Haversine 距离过滤 2 公里外结果。
- 缺少步行时间时，根据直线距离生成有明确标识的估算值。
- 保留来源 URL、坐标、评分、营业信息、照片和抓取时间。
- 缓存数据与 live 数据永不混标。

### 4. 每用户刷新协调器

每个用户维护：

```text
latestPosition
lastAcceptedAt
inFlightPromise
pendingLatestPosition
candidateVersion
liveCandidates
qualitySummary
lastError
```

行为：

- `start-trip` 立即建立会话并受理第一次后台采集。
- 定时位置更新只替换 `pendingLatestPosition`。
- 当前任务完成后，如果存在更新的位置且已满足频率限制，再启动下一轮。
- 成功结果以新数组原子替换，避免接口读到半合并状态。
- 失败保留上一版候选，并将模式标为 `degraded`。

### 5. Moss 低延迟适配器

本地镜像是当前请求的同步事实来源：

- `remember()` 先更新本地镜像，再把 `addDocs()` 放入每用户写入队列。
- 同一用户的写入保持顺序，不同用户可并行。
- `pushIndex()` 继续防抖，并在行程结束和进程关闭时尽力完成。
- 失败写入保留在队列中做有限重试，健康状态暴露待同步数量。

SessionIndex：

- 首次行程启动时后台创建或恢复 SessionIndex。
- 云端加载有独立状态，不阻塞页面开始。
- 云端恢复完成后与本地镜像按文档 ID 合并。
- 本地刚写入但尚未进入 SessionIndex 的文档，在召回结果中与 Moss 查询结果合并去重。

召回：

- SessionIndex 可用时启动本地语义查询。
- 500ms 截止时间到达后立即返回本地镜像结果。
- 结果包含 `source: moss | local`、耗时和是否超时。
- 用户 API 不因后台写入或推送失败返回 500。

## 推荐数据流

```text
页面启动行程
  → 获取 GPS
  → start-trip 立即建立会话
  → 后台启动 Bright Data discovery
  → 后台预热 Moss SessionIndex
  → 用户完成访谈，本地记忆立即可用
  → recommend 在 500ms 内完成记忆召回
  → 对当前最佳候选快照评分
  → Bright Data 新快照到达
  → 前端轮询发现 candidateVersion 变化
  → 更新地点池、质量面板和后续推荐
```

每 60 秒：

```text
获取最新 GPS
  → location-refresh
  → 刷新协调器节流/合并
  → Bright Data 后台采集
  → 新候选快照原子发布
```

## 界面验收面板

展示：

- 定位来源、精度、采集时间和半径。
- Bright Data `live/cached/degraded/refreshing`。
- live 地点数量、类别数量、候选版本和最近成功时间。
- 是否达到 `20 places / 4 categories / 2km`。
- 当前后台任务状态和上一轮耗时。
- Moss `live/fallback/in-memory`。
- Moss 召回耗时、是否超时、待同步数量和应用的记忆。

页面不得在 `file://` 模式下声称服务已连接；必须通过 `http://localhost:3000` 使用。

## 错误处理

- GPS 拒绝、不可用或超时：显示手动地址输入。
- 坐标非法：API 返回 400，不触发外部调用。
- Bright Data 401/403：标记凭证或账户权限错误，不记录 Key。
- Bright Data discovery 超时或失败：保留上一版候选并标记 degraded。
- live 结果不足：发布真实结果并标记 insufficient，不用缓存补足 live 计数。
- Moss 未配置：使用 in-memory 模式。
- Moss 查询超时：使用 local fallback。
- Moss 写入失败：本地记忆继续生效，后台有限重试。

所有错误消息必须经过密钥脱敏。

## 隐私与费用控制

- GPS 只用于当前行程附近搜索，不写入 Moss 长期记忆。
- API 和日志不输出完整精确坐标；调试面板只显示经过舍入的位置。
- Bright Data Key 和 Moss Project Key 只存在于服务端 `.env`。
- 只有行程活跃且页面可见时执行一分钟刷新。
- 同一用户禁止采集任务重叠。
- 结束行程立即停止前端定时刷新。

## 测试策略

### 单元测试

- 坐标、精度、半径验证。
- Haversine 距离与 2 公里过滤。
- Provider 类别映射和业务类别统计。
- place_id 与复合键去重。
- 丰富度判定和缺失类别选择。
- 每用户 60 秒节流、在途合并和最新位置覆盖。
- Moss 500ms 截止、本地回退、写入队列和顺序保证。

### 适配器测试

- Bright Data 综合查询一次达到目标时不补查。
- 结果不足时只补查缺失类别。
- discovery 失败时保留上一版候选。
- Moss 慢 `addDocs()` 不延迟 `remember()`。
- Moss 慢查询在截止时间后返回本地结果。
- Moss 恢复结果与本地未同步文档正确合并。

### API 测试

- `start-trip` 和 `location-refresh` 正确转发位置。
- 非法坐标不调用 Bright Data。
- `location-refresh` 立即返回，不等待外部任务。
- `nearby-status` 返回版本、质量和候选来源。
- 访谈/反馈不会等待 Moss 写入。
- 推荐响应返回 Moss 耗时、来源和应用记忆。
- 健康接口不泄露密钥。

### 前端测试

- GPS 成功路径。
- GPS 拒绝后的手动地址路径。
- 每 60 秒刷新且页面隐藏时暂停。
- 新候选版本到达时更新验收面板。
- cached、degraded 和 live 不混淆。

### Live 验收

- 使用真实 Bright Data Key 触发当前位置 discovery，确认返回记录含真实来源和坐标。
- 实际统计地点数、类别数、半径和完成耗时；不足时如实失败。
- 使用真实 Moss Project ID/Key 验证 SessionIndex 恢复、查询、后台写入和推送。
- 记录交互耗时，验证访谈/反馈目标 300ms、召回截止 500ms。

## 环境变量

```dotenv
BRIGHTDATA_API_KEY=
BRIGHTDATA_GOOGLE_MAPS_DATASET_ID=gd_m8ebnr0q2qlklc02fz
BRIGHTDATA_COLLECTOR_ID=
BRIGHTDATA_COUNTRY=us
BRIGHTDATA_TIMEOUT_MS=30000
BRIGHTDATA_REFRESH_INTERVAL_MS=60000
BRIGHTDATA_RADIUS_METERS=2000

MOSS_PROJECT_ID=
MOSS_PROJECT_KEY=
MOSS_MODEL=moss-minilm
MOSS_QUERY_ALPHA=0.6
MOSS_QUERY_DEADLINE_MS=500
MOSS_PUSH_ON_TRIP_END=true
```

## 非目标

- 不把 GPS 位置保存为长期用户画像。
- 不保证外部 Provider 在固定时间内返回 20 个地点。
- 不为不足结果生成虚构地点。
- 不在本轮引入新的地图 UI、路线导航或付费地图供应商。
- 不修改 Greedy Score 的产品规则，除非为真实距离或缺失数据兼容所必需。

## 完成定义

- 所有非 live 自动测试通过。
- 页面可从 GPS 获取当前位置并在行程期间每 60 秒刷新。
- Bright Data 后台采集不会阻塞页面，结果按版本自动发布。
- UI 清楚显示真实数量、类别、半径、来源、耗时和是否达标。
- Moss 访谈/反馈不等待云端写入，召回有 500ms 截止和本地回退。
- `.env.example`、README、健康接口和 live 测试与新行为一致。
- 真实 Provider 凭证存在时运行 live 验收；凭证缺失时明确列出未验证项。
