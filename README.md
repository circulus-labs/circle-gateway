# circle-gateway

Circle 的网关：客户端和每个用户的 agent 容器之间的中间层。整体架构见 [circle-docs/architecture.md](../circle-docs/architecture.md)，部署拓扑见 [circle-docs/deployment.md](../circle-docs/deployment.md)。

现状：**单用户模式可用**（自部署：网关 + 一个 agent 容器，`docker compose up`）。多租户模式（SaaS，配合 circle-server）还没做。

## 职责

- 两个入口，两个端口：**客户端入口**（`:8080`，对外）和 **agent 入口**（`:8081`，`/v1/agent`，只在内部网络开放）。agent 容器带 agent 凭证**主动连入**并保持长连接，网关不主动连容器
- 在 agent 连接上说 dsh SDK JSON-RPC，网关是客户端一方：连上后 `initialize`（模型、工作目录、声明 `userQuestions` 和 `approvalRequests`），再 `session/resume` 用户唯一的会话（`main`）；运行时重启后自动重来一遍
- 把 dsh 的 `session.event` / `session.status` 翻译成客户端协议的事件和 agent 状态
- 把 `user-question/ask` 和 `approval/request` 变成卡片，把任何一台设备的回答送回 dsh，并让其他设备上的卡片消失
- 多端同步：对话事件存进 SQLite，带递增的 `seq`；客户端重连时按游标补发
- 离线排队：agent 不在线时，用户消息进持久化的发件箱，agent 回来后按顺序送达
- 附件：客户端先上传（`POST /v1/attachments`），消息里带附件 id；图片内联进 `session/query` 交给 dsh，其他文件先让 agent-host 存进工作区（`circle/attachment.save`），再告诉模型路径
- 设备：设置码配对、每台设备一个凭证（只存哈希）、设备列表和吊销
- abort：让 agent-host 重启 dsh（dsh 没有取消方法），会话随后恢复
- 提醒事项（日程）：列表存在网关，设备和 agent（经 agent 入口）读写同一份；带时间的提醒到点时记一条 `reminder_due` 事件，再像用户消息一样经发件箱交给 agent（`<circle-reminder>`），由 agent 提醒用户
- 文献库：agent 的 `@circle/dsh-papers` 把工作区里的文献库（论文信息、PDF、笔记、译文）镜像过来，设备只读，有变化时推 `papers_changed`
- connectors（现在只有 Gmail）：替用户走 OAuth 授权，保管 refresh token（加密存储）和 OAuth 应用的 client secret，给容器里的插件发短期 access token。多租户模式下这部分应该归 circle-server

不负责：账号体系、计费、容器编排（circle-server）；agent 能力本身（dsh 和 circle-plugins）。

## 目录

| 路径 | 内容 |
|---|---|
| `protocol/` | `@circle/protocol`：客户端协议 v1 的类型和解析函数，网关和客户端共用（由早先的 `protocol-draft` 演变而来） |
| `e2e/` | `@circle/e2e`：设备和 agent 之间的端到端加密（身份密钥、配对码、Noise IK 会话），agent-host 和客户端共用；网关只转发密文。见 [e2e/README.md](e2e/README.md) 和 circle-docs/e2e-relay.md（方案 B，进行中） |
| `gateway/src/gateway.ts` | 两个 HTTP/WebSocket 入口、HTTP API、鉴权 |
| `gateway/src/conversation.ts` | 一个用户的对话：agent 初始化与恢复、卡片、发件箱、向各设备广播 |
| `gateway/src/agent-link.ts` | agent 连接上的 JSON-RPC 客户端 |
| `gateway/src/translate.ts` | dsh ↔ 客户端协议的翻译，包括用户消息和附件变成 dsh 的 content blocks（dsh 升级时主要看这个文件） |
| `gateway/src/connectors.ts` | connector 目录（含每个工具和它的默认权限）、OAuth 授权（PKCE）、refresh token 的加密存储和刷新、吊销、工具权限 |
| `gateway/src/plugins.ts` | 插件目录（文献、日程的每个工具和它的默认权限，要和 circle-plugins 里插件的 `TOOLS` 表一致）、插件开关和工具权限 |
| `gateway/src/reminders.ts` | 用户的提醒事项（日程）：增删改查、到点时把提醒交给对话（记 `reminder_due`、经发件箱发给 agent） |
| `gateway/src/store.ts` | SQLite（`node:sqlite`）：设备、设置码、事件、卡片、发件箱、connector 授权和用户改过的工具权限、提醒事项、文献库镜像（含 PDF） |
| `gateway/src/model-ref.ts` | `provider/model` 拆分，复制自 circle-agent `host/src/model-ref.ts`，两边要保持一致 |
| `gateway/src/chat.ts` | `circle-chat`：开发用的终端客户端 |
| `compose.yaml` | 自部署：网关 + agent 两个服务 |
| `setup.sh` | 自部署配置：交互式或用参数选模型、填 key 等，写进 `config/config.json` 和 `.env` 后启动 compose |
| `gateway/src/settings.ts` | 模型设置：存储和校验、`config.json` 导入、发给 agent 的自定义端点 |
| `secrets/` | 自部署时放 OAuth 应用的 JSON（不进 git，也不进镜像），只读挂进网关 |

## 客户端协议速览

完整定义在 [protocol/src/index.ts](protocol/src/index.ts)，文字版在 circle-docs/architecture.md 的「客户端协议」一节。

| | |
|---|---|
| `GET /v1/info` | 服务身份、`serverId`、版本 |
| `POST /v1/pair` | 设置码 → 设备凭证 |
| `GET /v1/devices`、`DELETE /v1/devices/:id` | 设备管理 |
| `GET /v1/history?since=&limit=` | 翻历史 |
| `POST /v1/attachments?name=`、`GET /v1/attachments/:id` | 上传附件（请求体是文件，最大 20 MB）、下载附件 |
| `GET /v1/connectors`、`POST /v1/connectors/:id/connect`、`DELETE /v1/connectors/:id` | connector 状态（含每个工具的权限）、开始授权、断开 |
| `PUT /v1/connectors/:id/tools/:tool` | 改一个工具的权限：`allow` / `ask` / `deny` |
| `GET /v1/plugins`、`PUT /v1/plugins/:id`、`PUT /v1/plugins/:id/tools/:tool` | agent 自带插件（文献、日程）的列表、开关、每个工具的权限；插件从 `GET /v1/agent/plugins` 读取并执行 |
| `PUT/DELETE /v1/plugins/:id/keys/:name` | 插件的外部服务 key（比如文献的 OpenAlex），和模型的 key 一样转给 agent 的凭证库，网关不保存 |
| `GET /v1/reminders`、`POST /v1/reminders`、`PATCH /v1/reminders/:id`、`DELETE /v1/reminders/:id` | 提醒事项（日程）；agent 入口上同样的接口在 `/v1/agent/reminders`，给 `@circle/dsh-reminders` 插件用 |
| `GET /v1/settings`、`PATCH /v1/settings` | 模型设置：模型、推理强度、自定义端点、各家 key 的状态；改的时候带上 `revision`，过期了返回 409 |
| `PUT /v1/settings/credentials/:name`、`DELETE …` | 设置或删除一个 key：原样转给 agent 的凭证库，网关不保存、不记日志，只返回状态 |
| `GET /v1/models` | agent 能用的供应商和模型（含价格、上下文长度、可选的推理强度） |
| `GET /v1/papers`、`GET /v1/papers/:id/pdf`、`GET /v1/papers/documents/:kind/:name` | 文献库（只读）：论文列表、PDF、笔记和译文；agent 入口上用 `PUT` / `DELETE /v1/agent/papers/…` 写入，给 `@circle/dsh-papers` 插件用 |
| `GET /v1/oauth/callback` | 提供方授权后浏览器跳回的页面 |
| `WS /v1/client` | `hello` → `ready` + 补发事件，之后实时推送 `event` / `agent` / `reminder` / `reminder_deleted` / `settings` |

## 环境要求

- Node.js 24.9 或更高、pnpm 10（本地开发、跑测试、用 `circle-chat`）
- Docker（自部署和端到端验证）；agent 镜像在 circle-agent 里构建：`cd ../circle-agent && pnpm image`

## 如何验证

### 1. 单元测试（不需要 Docker，不花 token）

```bash
pnpm install
```

```bash
pnpm test
```

测试用一个假的 agent（按 dsh 的线上格式应答）连进网关，覆盖：配对和鉴权、离线排队后送达、卡片多端显示且先答者生效、断线答卡后重新送达、按游标补发、abort、凭证吊销、网关重启后数据还在。
附件的测试：上传鉴权、按文件头判断图片（扩展名是 .png 但内容不是图片的算普通文件）、文件名去掉目录、超过 20 MB 返回 413、图片内联和文件先存进容器、只有附件的消息、未知附件 id 被拒、旧 agent 镜像收不了文件时的送达失败提示、排队中的附件在网关重启后照样送达、旧数据库自动加列。
connector 的测试用一个假的 Google：授权链接的参数、伪造或重放的 `state` 被拒、PKCE 校验、refresh token 在数据库文件里是密文、只有 agent 凭证能取 token、并发刷新只刷一次、授权被撤销后变成 `expired`、断开时吊销、日志里没有 token、用户拒绝授权、授权后查不到账号时吊销刚拿到的授权；工具权限的默认值、修改、非法值、旧授权标成 `outdated`、断开后设置还在。
模型设置的测试：`config.json` 导入（key 交给 agent 后从文件删掉，交接只发生一次；文件没变时设备的修改保留；改了文件再导入；坏文件不影响现有设置），按 agent 的模型目录校验模型和推理强度，`revision` 冲突返回 409，换模型时重启运行时并带上新的推理强度，回复中途的修改等空闲后生效，自定义端点下发给 agent，key 只转发不落盘、不进日志，agent 拒绝的模型自动回滚，运行时用的模型不对时自动重启，旧 agent 镜像照常工作。
35 个测试都显示 `✔` 即通过。

### 2. 自部署 + 真实模型

用 `setup.sh` 选模型、填 key，然后它执行 `docker compose up -d --build`：

```bash
./setup.sh
```

它会逐项询问：模型供应商（OpenAI、Anthropic、Gemini、DeepSeek、OpenRouter 等，或者任意 OpenAI 兼容的自定义端点）、模型 id、API key（输入时不回显）、推理强度、端口、时区。也可以全用参数，不问任何问题：

```bash
./setup.sh --model openai/gpt-6-luna --key "$OPENAI_API_KEY" -y
```

```bash
./setup.sh --model ollama/qwen3:8b --base-url http://host.docker.internal:11434/v1 -y
```

`./setup.sh --help` 列出全部参数；`--no-start` 只写配置不启动。它写两个文件：

- **`config/config.json`**：模型、推理强度、自定义端点和 key（格式见 [config.example.json](config.example.json)，也可以手写）。网关每次启动时读它：内容和上次导入时不一样才导入，所以改文件能生效，而文件不动时客户端里做的修改一直有效。里面的 `credentials` 只用一次：网关把 key 交给 agent 容器的凭证库，交接成功后从文件里删掉；网关自己不保存 key。
- **`.env`**：只放部署参数（端口、时区、agent 镜像）。旧版放在 `.env` 里的 key 会被搬进 `config.json`，`.env` 里那几行会被注释掉。

装好以后，模型、推理强度、key 和自定义端点都在客户端的 **设置 → 模型** 里改，所有设备看到的是同一份设置。key 只能写入不能读出，界面上最多显示末 4 位。换模型时，如果 agent 正在回复，会等这轮结束，再重启 dsh 运行时（几秒钟，会话保留）；如果 agent 拒绝新模型，会自动换回上一个能用的模型，并在对话里提示。

agent 凭证不用填：网关首次启动时自己生成，通过共享卷交给 agent。默认模型是 `openai/gpt-6-luna`。模型命名、供应商列表和 key 的存放方式见 circle-agent README 的「模型」。

```bash
docker compose logs gateway
```

应该能看到 `agent connected`、`agent-host 0.1.0 (protocol 1), runtime running`，以及首次启动时打印的一次性设置码。用它配对本机的 `circle-chat`：

```bash
pnpm build
```

```bash
pnpm chat pair <设置码>
```

然后发一条会触发卡片的消息：

```bash
pnpm chat --say "用 ask_user_question 让我在 15:30 和 16:00 之间选一个，然后告诉我选了哪个" --auto
```

预期依次看到 `[agent running]`、`· ask_user_question ...`、一张问题卡片、`(answered)`、`circle: 你选择了 ...`、`[agent idle]`。

重启两个服务，确认会话和历史都在：

```bash
docker compose restart
```

```bash
pnpm chat --say "我刚才选了哪个时间？" --auto
```

再配对第二台设备，确认它能看到同一条对话（不带参数运行 `pnpm chat` 进入交互模式，开头会灰色显示最近的历史）：

```bash
docker compose exec gateway circle-gateway setup-code
```

```bash
CIRCLE_CHAT_CONFIG=/tmp/circle-chat-2.json pnpm chat pair <新设置码>
```

```bash
CIRCLE_CHAT_CONFIG=/tmp/circle-chat-2.json pnpm chat
```

在交互模式里 `/stop` 打断 agent，`/quit` 退出。

### 方案 B：端到端加密（试用，分支 `feat/e2e-relay`）

中继 + 一个自带 home 服务器的 agent 容器，设备和 agent 之间端到端加密，中继只转发密文（设计见 circle-docs/e2e-relay.md）。`circle-chat` 和桌面端都能用；桌面端在欢迎页选“端到端加密”，粘贴配对码。

```bash
(cd ../circle-agent && docker build --build-context circle-plugins=../circle-plugins --build-context circle-gateway=../circle-gateway -t circle-agent:e2e .)
docker compose -f compose.e2e.yaml up -d --build
docker compose -f compose.e2e.yaml logs agent | grep -A1 'Pair one'   # 第一次的配对码和 agent 指纹
pnpm build && pnpm chat pair 'circle://pair?…'                        # 配对，核对打印的指纹
pnpm chat                                                              # 之后照常聊天
pnpm chat pairing-code                                                 # 给另一台设备生成配对码
```

- 想沿用 v1 agent 的数据（模型 key、dsh 会话），先 `docker compose stop agent`，再加上 `CIRCLE_AGENT_DATA_VOLUME=circle_agent-data CIRCLE_AGENT_WORKSPACE_VOLUME=circle_agent-workspace` 启动。两个运行时不能同时用同一个卷。
- 不用 Docker 的快速试法：`node gateway/test/stack.mjs` 在一个进程里起中继、home（假 agent）和端点，并打印配对码。
- 保存的网站登录用 `agent-keys` 卷里的密钥加密（`CIRCLE_AGENT_KEYS_VOLUME` 可改名）。丢了它登录要重新填，备份时不要和 `agent-data` 放在一起。
- 改了 circle-agent 的 Dockerfile 或入口脚本后，用 `../circle-agent/scripts/check-isolation.sh <容器名>` 检查隔离。
- 还没做：Gmail 授权（OAuth 回调到不了 home）、推送。

### 3. 连接 Gmail（可选）

需要一个 Google Cloud 项目里的 OAuth 应用（只配一次）：

1. 在 Google Cloud Console 的「API 和服务」里启用 **Gmail API**。
2. 「OAuth 同意屏幕」：应用还在"测试"状态时，把要连接的 Google 账号加进**测试用户**。测试状态下授权 7 天就过期，到时在客户端里重新连接一次即可。
3. 「凭据」→「创建 OAuth 客户端 ID」，应用类型选**桌面应用**，下载 JSON，存成 `secrets/google-oauth-client.json`：

```bash
mkdir -p secrets && cp ~/Downloads/client_secret_*.json secrets/google-oauth-client.json && chmod 600 secrets/google-oauth-client.json
```

然后重建网关，日志里应该有 `Google connectors on (OAuth client type "installed")`：

```bash
docker compose up -d gateway
```

```bash
docker compose logs gateway | grep -i google
```

agent 镜像里要有 Gmail 插件（circle-plugins 的 `gmail/`，`pnpm image` 时一起装进去）。在桌面端打开 设置 → 连接器 → Gmail → 连接，浏览器里同意授权，回到 `127.0.0.1:8080/v1/oauth/callback` 看到"已连接"，桌面端的 Gmail 随即显示为已连接。

网关只申请一个权限 `gmail.modify`：读邮件、存草稿、发信、改标签、移到垃圾箱都在里面，不包括永久删除和改 Gmail 设置。2026-11-19 之前连接的授权只有 `gmail.readonly` 和 `gmail.send`，会显示"需要重新授权"，重新连接一次后才有存草稿、整理和删除。

点开 Gmail 能看到它的每个工具和权限（允许 / 先问我 / 不允许），默认读取直接做，存草稿直接做，发信、整理、删除先问。

验证：在对话里说"看看我最近两天的未读邮件"，应该直接看到 `搜索邮件` 的工具调用和结果，不弹卡片；让它"给我自己发一封测试邮件"，会弹一张审批卡片，显示收件人、主题和正文，点"发送"才发出。

为什么选**桌面应用**类型：Google 允许桌面应用跳回任意端口的 `http://127.0.0.1`，所以本机自部署不用登记跳转地址。网关放到别的机器上、要从别处访问时，`127.0.0.1` 就不对了：要设置 `GATEWAY_PUBLIC_URL`（浏览器访问网关客户端入口用的地址，比如 `https://circle.example.com`），并改用 **Web 应用**类型的 OAuth 客户端，把 `<GATEWAY_PUBLIC_URL>/v1/oauth/callback` 登记为已获授权的重定向 URI（Google 要求 https，`localhost` 除外）。

### 排错

- `agent` 日志里反复出现 `could not reach gateway: gateway answered HTTP 401`：agent 凭证对不上。最常见的原因是 `.env` 里带着 `CIRCLE_AGENT_TOKEN`（比如从 circle-agent 复制过来的），它优先于网关生成的凭证文件。删掉这一行后 `docker compose up -d`。
- 网关日志里有 `rolling back to …`：agent 拒绝了新选的模型（比如 catalog 里没有），已经换回原来的模型，原因写在客户端 设置 → 模型 顶部。
- 网关日志里有 `config: …` 开头的问题：`config.json` 写错了，这次没导入，现有设置不变。改好后 `docker compose restart gateway`。
- 网关日志里有 `could not hand … to the agent`：key 没交给 agent（通常是 agent 不在线），`config.json` 里的 key 会保留到交接成功为止。
- `turn failed [AUTH]`：模型 key 无效，在客户端 设置 → 模型 里更换（或者写进 `config.json` 的 `credentials` 后 `docker compose restart gateway`）。
- `turn failed [MISSING_CREDENTIAL]`：所选供应商的 key 没设置，报错里会写出变量名。
- 连接器页里 Gmail 显示"未配置"：网关没读到 OAuth 应用，看 `docker compose logs gateway` 里 `Google connectors` 那一行；文件放好后要 `docker compose up -d gateway`。
- Google 页面报 `access_denied` 或"尚未完成 Google 验证流程"：账号不在 OAuth 同意屏幕的测试用户里。
- 授权后的页面显示"没有连上"，提示 `Gmail API has not been used in project …`：到 Cloud Console 启用 Gmail API，过几分钟再点连接（这次 Google 给的授权网关已经吊销了，不会留在你的账号里）。
- Gmail 显示"授权已失效"：测试状态的授权 7 天过期，或者在 Google 账号里撤销了；点 ⋯ → 重新连接。

## 环境变量

| 变量 | 默认（镜像里） | 说明 |
|---|---|---|
| `GATEWAY_DATA_DIR` | `./data`（`/data`） | SQLite 数据库所在目录 |
| `GATEWAY_CLIENT_HOST` / `_PORT` | `127.0.0.1:8080`（`0.0.0.0:8080`） | 客户端入口 |
| `GATEWAY_AGENT_HOST` / `_PORT` | `127.0.0.1:8081`（`0.0.0.0:8081`） | agent 入口，不要发布到公网 |
| `GATEWAY_AGENT_TOKEN` | — | agent 凭证；或者用下一项 |
| `GATEWAY_AGENT_TOKEN_FILE` | — | 存 agent 凭证的文件，不存在时生成 |
| `CIRCLE_MODEL` | `openai/gpt-6-luna` | 还没有任何设置时的模型（`provider/model`）；之后以 `config.json` 和客户端的设置为准 |
| `GATEWAY_CONFIG_FILE` | —（compose 里是 `/run/circle-config/config.json`，即 `./config/config.json`） | 安装用的配置，见「自部署 + 真实模型」；目录要可写，网关才能在交接后删掉里面的 key |
| `CIRCLE_WORKSPACE` | `/workspace` | agent 容器里的工作目录 |
| `CIRCLE_SESSION` | `main` | 用户唯一的 dsh 会话 id |
| `GATEWAY_SETUP_CODE_TTL_HOURS` | `24` | 设置码有效期 |
| `GATEWAY_GOOGLE_OAUTH_CLIENT_FILE` | —（compose 里是 `/run/circle-secrets/google-oauth-client.json`） | 从 Google Cloud Console 下载的 OAuth 客户端 JSON；有它 Gmail 才能连 |
| `GATEWAY_SECRET_KEY_FILE` | `<GATEWAY_DATA_DIR>/secret.key` | 加密 connector 授权用的密钥，不存在时生成（权限 600）。丢了它，已连接的 connector 都要重新连 |
| `GATEWAY_PUBLIC_URL` | 请求里的 `Host` | 浏览器访问客户端入口的地址，用来拼 OAuth 跳转地址；本机自部署不用设 |

`circle-chat` 读 `CIRCLE_GATEWAY`（默认 `http://127.0.0.1:8080`）和 `CIRCLE_CHAT_CONFIG`（默认 `~/.config/circle/chat.json`，存设备凭证，权限 600）。

## 已知限制 / 下一步

- **多租户模式**未做：按用户路由、向 circle-server 换取 agent 凭证、唤醒休眠容器（`waking` 状态）。
- 设备凭证长期有效，没有 access / refresh 两段式；吊销是即时的。
- 配对只有设置码一种；"已有设备批准新设备"（circle-client `docs/connection-state.md` 第 5 节）待做。
- 没有逐 token 的流式输出：dsh 的 SDK 协议按步骤给出完整的 assistant 消息。
- `subagent.*`、`session.query.completed`、dsh 自己记录的 `user/message`（比如 goal 回合）还没有映射成事件。
- 用户消息的 `delivery: steer` 去掉了：dsh 的 SDK 协议没有对应接口，运行中发的消息会排在当前回合之后。
- 历史只增不减，没有清理策略。附件内容也存在 SQLite 里，同样不清理；上传了但最后没发出去的附件也会留着。
- connector 授权的加密密钥和数据库在同一个卷里，只能防"数据库文件单独泄露"；多租户模式下应该交给 circle-server 的 vault 或 KMS。
- 容器能拿到带 `gmail.modify` 权限的 access token。工具权限只约束模型通过工具做的事；容器被攻破时，可以绕过它直接调 Gmail API。要更严，就让网关代办写操作并在网关上审批。
- 网关的 connector 目录里写着每个工具的名字和默认权限，要和 circle-plugins 里插件的 `TOOLS` 表保持一致。
- 授权进行中的状态（`state`、PKCE verifier）只在内存里，网关重启后要重新点"连接"。
