# Greedy Trip — Anti-Itinerary Voice Agent

> Bright Data understands the world around you. Moss remembers the traveler inside you. Greedy Trip decides what you should do next.

Greedy Trip 不生成固定行程表。它通过简短访谈和持续反馈理解旅行者，每次只选择当前最值得去的一个地点；当用户拒绝、变累、变饿或目的地关闭时，立即重新评分。

## 快速启动

需要 Node.js 20 或更高版本。

```powershell
cd C:\Users\Eric-\Desktop\greedy-trip
npm install
npm start
```

在 Chrome 打开 [http://localhost:3000](http://localhost:3000)。第一次启动行程时允许位置权限；拒绝定位时可以手动输入地址。第一次使用语音时允许麦克风权限；Web Speech API 不可用时，文字输入始终可用。

所有第三方凭据均为可选项。没有任何 key 时，应用使用 `data/places.json` 和进程内 Moss 镜像，仍可完成整个 Demo。

## Provider 模式

界面和 `/api/health` 显示真实的运行模式：

| 模式 | 含义 |
|---|---|
| `live` | 最近一次真实 provider 操作成功 |
| `degraded` | 已配置凭据，但最近一次调用失败，当前使用本地兜底 |
| `cached` | Bright Data 未配置，或 live discovery 尚未成功 |
| `in-memory` | Moss 未配置，记忆只保存在当前 Node 进程 |

“配置了 key”不会被直接显示为 `live`。

## Bright Data 配置

项目使用 Bright Data 官方 [Google Scraper API](https://docs.brightdata.com/datasets/scrapers/google/introduction) 做 Google Maps location discovery；已有 [`@brightdata/sdk`](https://docs.brightdata.com/api-reference/SDK-JS) Scraper Studio 路径保留用于单地点刷新兼容。

```dotenv
BRIGHTDATA_API_KEY=
BRIGHTDATA_COLLECTOR_ID=
BRIGHTDATA_COUNTRY=us
BRIGHTDATA_TIMEOUT_MS=30000
BRIGHTDATA_GOOGLE_MAPS_DATASET_ID=gd_m8ebnr0q2qlklc02fz
BRIGHTDATA_DISCOVERY_TIMEOUT_MS=180000
BRIGHTDATA_POLL_INTERVAL_MS=5000
BRIGHTDATA_REFRESH_INTERVAL_MS=60000
BRIGHTDATA_RADIUS_METERS=2000
```

Google Maps discovery 使用官方数据集 `gd_m8ebnr0q2qlklc02fz`，按 `country`、`lat`、`long`、`zoom_level` 和 `keyword` 搜索。Provider 完成时间通常为 30 秒到数分钟，因此页面不会等待：启动后在后台采集，完成时按候选版本自动更新。

行程活跃且页面可见时，浏览器每 60 秒提交最新 GPS。服务端保证同一用户最多一个采集任务在途，并只保留最新排队位置。结果经过 2 公里过滤、稳定去重和五类映射；目标是至少 20 个真实地点和 4 类，不足时只补查缺失类别，并在界面如实显示未达标。

`BRIGHTDATA_COLLECTOR_ID` 为可选兼容配置，不再是附近地点 live discovery 的必要条件。旧 `BRIGHTDATA_TOKEN` 仍只作为 API key 回退。

## Moss 配置

项目使用官方 [`@moss-dev/moss`](https://docs.moss.dev/docs/reference/js/api) 和 `SessionIndex`。

```dotenv
MOSS_PROJECT_ID=
MOSS_PROJECT_KEY=
MOSS_MODEL=moss-minilm
MOSS_QUERY_ALPHA=0.6
MOSS_QUERY_DEADLINE_MS=500
MOSS_PUSH_ON_TRIP_END=true
```

每位用户复用一个本地 SessionIndex：

1. `client.session()` 创建本地实时会话。
2. `loadIndex()` 尝试恢复以前推送的长期记忆。
3. 访谈和反馈先写入本地镜像，`addDocs(..., { upsert: true })` 在每用户有序后台队列执行。
4. `query()` 最多等待 500ms；超时立即使用本地镜像。
5. `pushIndex()` 在防抖周期、行程结束或服务关闭时同步。

`start-trip` 只重置本次旅行状态，不会默认删除长期偏好。API 调用显式传入 `reset_memory: true` 才会清除该用户记忆。

Moss 返回的 profile patch 会经过 `lib/profile.js` 白名单验证。疲劳和饥饿属于当前行程状态，不会在下一次旅行中被恢复为长期特征。

## API

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/start-trip` | 开始新行程、恢复长期偏好、加载候选地点 |
| POST | `/api/location-refresh` | 受理最新 GPS；60 秒节流且不等待采集完成 |
| GET | `/api/nearby-status` | 候选版本、数量、类别、来源和后台刷新状态 |
| POST | `/api/interview` | 保存三问访谈结果 |
| POST | `/api/recommend` | 召回 Moss 记忆并执行 Greedy Score |
| POST | `/api/feedback` | 接受、拒绝或更新当前状态 |
| POST | `/api/refresh-place` | 用 Bright Data 重新验证一个地点 |
| POST | `/api/end-trip` | 推送当前 Moss session |
| GET | `/api/state` | Demo 调试状态 |
| GET | `/api/health` | 无秘密信息的服务与 provider 健康状态 |

## 测试

```powershell
npm test
npm run test:unit
npm run test:integration
npm run test:live
```

单元、adapter 和 API 测试不访问付费服务。live smoke test 只有在显式设置下列变量时运行：

```dotenv
RUN_LIVE_TESTS=1
BRIGHTDATA_API_KEY=...
MOSS_PROJECT_ID=...
MOSS_PROJECT_KEY=...
```

缺少凭据时，live 测试显示 `SKIP`，不会伪装成通过。

## 项目结构

```text
greedy-trip/
├── server.js                 # Express app、输入校验、API、health、优雅关闭
├── engine.js                 # 可解释 Greedy Score 与中英文意图解析
├── lib/
│   ├── place.js              # Bright Data/cache 共用 Place 契约
│   ├── nearby.js             # 距离、分类、去重和 20/4 质量判定
│   ├── refresh-coordinator.js# 每用户 60 秒节流和非重叠刷新
│   └── profile.js            # Moss profile patch 白名单
├── adapters/
│   ├── brightdata-google.js  # 官方 Google Maps trigger/progress/snapshot
│   ├── brightdata.js         # discovery、自适应补齐和 collector 兼容
│   └── moss.js               # SessionIndex、本地先写和 500ms 截止
├── data/places.json          # 离线候选地点与契约夹具
├── public/location.js        # 可测试的浏览器 GPS 一分钟控制器
├── public/index.html         # 前端、验收面板、Web Speech API
└── test/
    ├── unit/
    ├── adapters/
    ├── api/
    └── live/
```

## 三分钟 Demo

1. 点击 **Start Trip** 并允许位置权限；确认验收面板显示 GPS、后台采集状态、地点数和类别数。
2. 回答：`Art and hidden places, nothing too touristy`、`I can walk a lot`、`Quiet`。
3. 查看 Greedy Score 推荐和解释。
4. 说 `No, that sounds too touristy`，观察 Moss 偏好更新和推荐变化。
5. 点击 **Go Here**，再点击 **Simulate: destination closed**，观察关闭后的即时重选。
6. 说 `I'm tired and hungry`，观察距离、座位和食物权重改变。

## 安全与限制

- 所有密钥只存在于服务端环境变量，不进入浏览器响应。
- provider 错误会脱敏；Authorization token 不写入 health 或日志。
- live 测试可能产生第三方 API 用量，必须显式启用。
- Web Speech API 的识别质量和可用性取决于浏览器及网络。
- 本项目是 Hackathon MVP；服务端 trip session 仍保存在单进程内存中。
