# circle-gateway

Circle 的网关。设备和 agent 之间端到端加密：网关只做**中继**，转发密文；保存对话、说客户端协议的**对话服务器（home）**也在这个仓库里，但跑在用户自己的 agent 容器中。

```
桌面端 / iOS / circle-chat ──密文──► 中继 ◄──密文── agent 容器（主动连出，不开端口）
                                                  ├─ home：解密、对话、设备、设置
                                                  ├─ browserd：浏览器、网站密钥
                                                  └─ agent-host + dsh：模型和工具
```

设计见 [circle-docs/e2e-relay.md](../circle-docs/e2e-relay.md)。没有端到端加密的旧方案（v1）在 [docs/v1.md](docs/v1.md)。

## 部署和运行

### 1. 准备

- Docker（要有 compose 和 buildx 的命名构建上下文，Docker Desktop 自带）
- 三个仓库放在同一个目录下，用同一个分支：`main` 是发布过的版本，要开发中的就都切到 `dev`

```bash
git clone https://github.com/circulus-labs/circle-gateway.git
git clone https://github.com/circulus-labs/circle-agent.git
git clone https://github.com/circulus-labs/circle-plugins.git
```

### 2. 第一次启动

构建 agent 镜像（约 2 GB，第一次要几分钟）：

```bash
cd circle-agent
docker build --build-context circle-plugins=../circle-plugins --build-context circle-gateway=../circle-gateway -t circle-agent:e2e .
```

启动中继和 agent。**下面的命令都在 circle-gateway 目录里运行，都要带 `-f compose.e2e.yaml`**（不带就是 v1）：

```bash
cd ../circle-gateway
docker compose -f compose.e2e.yaml up -d --build
```

### 3. 配对第一台设备

```bash
docker compose -f compose.e2e.yaml logs agent | grep -E -A1 'fingerprint|Pair one'
```

记下 agent 指纹（`XXXX-XXXX-…`），复制从 `circle://` 开始到行尾的那一段（不要带前面的 `agent-1 | [e2e]`；一次性，24 小时内有效）。打开[桌面端](../circle-client/desktop/README.md)，选**端到端加密**，粘贴配对码，点**配对并连接**。然后在 设置 → 通用 核对 **agent 指纹**，和日志里的要一致。

**配对码等于钥匙**：里面有一次性密钥，谁先用谁就配对成功，不要发到聊天里。

### 4. 填模型的 key

在桌面端 **设置 → 模型** 里添加模型提供商、填 API key，再在输入框旁边选模型和推理强度，然后就可以聊天了。key 只存在 agent 容器里，只能写入不能读出。

### 日常

| 要做什么 | 命令 |
|---|---|
| 看状态 | `docker compose -f compose.e2e.yaml ps` |
| 看日志 | `docker compose -f compose.e2e.yaml logs -f agent`，出现 `runtime running` 就可以用了 |
| 停 / 再启动 | `docker compose -f compose.e2e.yaml stop` / `… start` |
| 重启 agent | `docker compose -f compose.e2e.yaml restart agent` |
| 配对新设备 | 已配对的桌面端：设置 → 通用 → 添加设备 → 生成（10 分钟内有效） |
| 移除设备 | 设置 → 设备 |
| **全部删掉重来** | `docker compose -f compose.e2e.yaml down -v`。对话、key、登录、配对都会删掉，不能恢复；**`.env` 里指定的卷也会被删** |

容器的重启策略是 `unless-stopped`：Docker 启动后会自动起来。

### 更新

```bash
for r in circle-gateway circle-agent circle-plugins; do git -C ../$r pull --ff-only; done
(cd ../circle-agent && docker build --build-context circle-plugins=../circle-plugins --build-context circle-gateway=../circle-gateway -t circle-agent:e2e .)
docker compose -f compose.e2e.yaml up -d --build
../circle-agent/scripts/check-isolation.sh circle-e2e-agent-1
```

最后一行检查模型的工具读不到、也换不掉密钥和身份，应该输出 `isolation holds`。

| 改了什么 | 要做什么 |
|---|---|
| circle-agent、circle-plugins，或本仓库的 `gateway/`、`e2e/`、`protocol/` | 重建 agent 镜像，再 `up -d` |
| 中继（`relay.ts`、`relay-bin.ts`） | `docker compose -f compose.e2e.yaml up -d --build relay` |
| 桌面端 | 见 [desktop/README.md](../circle-client/desktop/README.md) |

2026-11-30 之前的版本把网站登录明文存盘：更新时会清掉，要重新填。

### 数据和备份

| 卷 | 内容 |
|---|---|
| `circle-e2e_agent-data` | 对话、设备、agent 的身份私钥、模型 key、浏览器 profile、加密后的网站登录 |
| `circle-e2e_agent-workspace` | agent 的工作目录、文献库 |
| `circle-e2e_agent-keys` | 解开网站登录的密钥。**丢了它登录要重新填；不要和 `agent-data` 备份在一起** |
| `circle-e2e_relay-data`、`circle-e2e_relay-credential` | 中继认识的设备、agent 连中继的凭证。没有对话内容 |

`agent-data` 里除了网站登录都是明文，备份要自己加密。丢了身份私钥，所有设备都要重新配对。

**用已有的数据卷**（比如从 v1 换过来）：先停掉用着它的 agent（v1 是 `docker compose stop agent`），再把卷名写进 `.env`。两个 agent 不能同时用同一个卷。

```bash
CIRCLE_AGENT_DATA_VOLUME=circle_agent-data
CIRCLE_AGENT_WORKSPACE_VOLUME=circle_agent-workspace
```

容器已经建过的话，只 `up -d` 不会换卷，要重建一次：

```bash
docker compose -f compose.e2e.yaml up -d --force-recreate agent
docker inspect circle-e2e-agent-1 --format '{{range .Mounts}}{{.Name}} {{end}}'
```

**一定要写进 `.env`**，不要只在终端里 `export`：以后哪次更新忘了 export，容器重建时就会悄悄换成一套空的卷，看起来像数据全丢了（其实还在原来的卷里）。启动时提示 `volume … already exists but was not created by Docker Compose`，或 `… was created for project "circle"`，可以忽略。

### 从别的机器连

中继默认只监听本机的 `127.0.0.1:8090`。要让手机或别的电脑连，在前面放一个带 TLS 的反向代理（要支持 WebSocket），转发到 8090，并在 `.env` 里写上设备访问它用的地址，它会写进配对码：

```bash
CIRCLE_RELAY_PUBLIC_URL=https://relay.example.com
```

内容本来就是端到端加密的，TLS 用来保护设备连中继的凭证，并挡住对元数据的窥探。**公网部署还没有实测过**；托管方案见 [circle-docs/hosted.md](../circle-docs/hosted.md)。

### 不用桌面端：`circle-chat`

开发用的终端客户端，需要 Node.js 24.9 或更高、pnpm 10：

```bash
pnpm install && pnpm build
pnpm chat pair 'circle://pair?…'    # 配对，核对打印的指纹
pnpm chat info                      # agent 和这台设备的指纹
pnpm chat                           # 聊天，/stop 打断，/quit 退出
pnpm chat pairing-code              # 给另一台设备生成配对码
```

它把设备私钥**明文**存在 `~/.config/circle/chat.json`（权限 600）；桌面端的在系统钥匙串里。完全不用 Docker 的试法：`node gateway/test/stack.mjs` 在一个进程里起中继、home 和假 agent，并打印配对码。

### 排错

- **桌面端显示已连接，但消息发不出去**：`0.1.0-beta.1` 之前的桌面端发现不了已经断掉的连接，退出再打开，或者更新。之后的版本最多 75 秒左右会自己重连。
- **日志里没有配对码**：只在一台设备都没配对时打印。用已配对的设备生成；都丢了的话，在 `compose.e2e.yaml` 的 agent 环境变量里加 `CIRCLE_PAIRING: always`，`up -d` 后每次启动都会打印，用完去掉。
- **对话、key 全不见了**：先别重新配置，多半是漏了 `.env` 里的卷名，挂上了空的卷。按「数据和备份」里的办法看挂的是哪个卷、换回来。
- **`entrypoint: … was not made by this container`**：数据卷里的目录不是 `circle` 用户建的，已经挪到 `*.untrusted-<时间>`，没有使用。以前用 `--user node` 跑过会这样；否则要当心是不是被动过手脚。
- **`login "…" cannot be opened`**：密钥卷换过，或者文件被改过。原文件另存为 `secrets.json.unreadable-<时间>`，没有删。
- **`entrypoint: no volume at /keys`**：没挂 `agent-keys` 卷，密钥退回到数据卷里，保护变弱。
- **`turn failed [AUTH]` / `[MISSING_CREDENTIAL]`**：模型 key 无效或没填，在 设置 → 模型 里改。
- **`rolling back to …`**：agent 拒绝了新选的模型，已换回原来的，原因写在 设置 → 模型 顶部。

## 职责

中继（`circle-relay`）：转发密文、配对时牵线、记住哪台设备属于哪个 agent。看不到内容，只看得到连接时间和流量大小。

home（agent 容器里的对话服务器），和 v1 的网关是同一份代码：

- 两个入口，两个端口：**客户端入口**（`:8080`）和 **agent 入口**（`:8081`，`/v1/agent`）。home 模式下都只监听容器内的回环地址，设备只能经中继、端到端加密进来；v1 里客户端入口对外。agent 容器带 agent 凭证**主动连入**并保持长连接，网关不主动连容器
- 在 agent 连接上说 dsh SDK JSON-RPC，网关是客户端一方：连上后 `initialize`（模型、工作目录、声明 `userQuestions` 和 `approvalRequests`），再 `session/resume` 用户唯一的会话（`main`）；运行时重启后自动重来一遍
- 把 dsh 的 `session.event` / `session.status` 翻译成客户端协议的事件和 agent 状态
- 把 `user-question/ask` 和 `approval/request` 变成卡片，把任何一台设备的回答送回 dsh，并让其他设备上的卡片消失
- 多端同步：对话事件存进 SQLite，带递增的 `seq`；客户端重连时按游标补发
- 离线排队：agent 不在线时，用户消息进持久化的发件箱，agent 回来后按顺序送达
- 附件：客户端先上传（`POST /v1/attachments`），消息里带附件 id；图片内联进 `session/query` 交给 dsh，其他文件先让 agent-host 存进工作区（`circle/attachment.save`），再告诉模型路径
- 设备：配对码（端到端）或设置码（v1）配对、每台设备一个凭证（只存哈希）、设备列表和吊销
- 网站密钥和浏览器画面：转给 browserd，不经手保存；凭据卡片把用户填的登录直接交给 browserd（home 模式）
- abort：让 agent-host 重启 dsh（dsh 没有取消方法），会话随后恢复
- 提醒事项（日程）：列表存在网关，设备和 agent（经 agent 入口）读写同一份；带时间的提醒到点时记一条 `reminder_due` 事件，再像用户消息一样经发件箱交给 agent（`<circle-reminder>`），由 agent 提醒用户
- 文献库：agent 的 `@circle/dsh-papers` 把工作区里的文献库（论文信息、PDF、笔记、译文）镜像过来，设备只读，有变化时推 `papers_changed`
- connectors（现在只有 Gmail）：Circle 没有统一的 Google 应用，每个用户在 Google Cloud 建一个自己的「桌面应用」OAuth 客户端，在客户端「设置 → 连接器」里按引导导入（存在数据目录的 `google-oauth-client.json`）；运营方也可以用 `GATEWAY_GOOGLE_OAUTH_CLIENT_FILE` 给所有人配一个。替用户走 OAuth 授权，保管 refresh token（加密存储）和 OAuth 应用的 client secret，给容器里的插件发短期 access token。多租户模式下这部分应该归 circle-server

不负责：账号体系、计费、容器编排（circle-server）；agent 能力本身（dsh 和 circle-plugins）。

## 目录

| 路径 | 内容 |
|---|---|
| `protocol/` | `@circle/protocol`：客户端协议 v1 的类型和解析函数，网关和客户端共用（由早先的 `protocol-draft` 演变而来） |
| `e2e/` | `@circle/e2e`：设备和 agent 之间的端到端加密（身份密钥、配对码、Noise IK 会话），home 和客户端共用。见 [e2e/README.md](e2e/README.md) |
| `gateway/src/relay.ts`、`relay-bin.ts` | 中继（`circle-relay`）：只转发密文 |
| `gateway/src/endpoint.ts` | home 模式的端点：经中继接设备、配对、解密，转给下面的网关 |
| `gateway/src/browser.ts` | 和 agent 容器里的 browserd 说话（网站密钥、浏览器画面） |
| `gateway/src/gateway.ts` | HTTP/WebSocket 入口、HTTP API、鉴权；home 模式和 v1 共用 |
| `gateway/src/conversation.ts` | 一个用户的对话：agent 初始化与恢复、卡片、发件箱、向各设备广播 |
| `gateway/src/agent-link.ts` | agent 连接上的 JSON-RPC 客户端 |
| `gateway/src/translate.ts` | dsh ↔ 客户端协议的翻译，包括用户消息和附件变成 dsh 的 content blocks（dsh 升级时主要看这个文件） |
| `gateway/src/connectors.ts` | connector 目录（含每个工具和它的默认权限）、OAuth 授权（PKCE）、refresh token 的加密存储和刷新、吊销、工具权限 |
| `gateway/src/plugins.ts` | 插件目录（文献、日程的每个工具和它的默认权限，要和 circle-plugins 里插件的 `TOOLS` 表一致）、插件开关和工具权限 |
| `gateway/src/reminders.ts` | 用户的提醒事项（日程）：增删改查、到点时把提醒交给对话（记 `reminder_due`、经发件箱发给 agent） |
| `gateway/src/store.ts` | SQLite（`node:sqlite`）：设备、设置码、事件、卡片、发件箱、connector 授权和用户改过的工具权限、提醒事项、文献库镜像（含 PDF） |
| `gateway/src/model-ref.ts` | `provider/model` 拆分，复制自 circle-agent `host/src/model-ref.ts`，两边要保持一致 |
| `gateway/src/chat.ts` | `circle-chat`：开发用的终端客户端 |
| `gateway/src/settings.ts` | 模型设置：存储和校验、`config.json` 导入、发给 agent 的自定义端点 |
| `compose.e2e.yaml` | **部署用**：中继 + agent（端到端加密） |
| `compose.yaml`、`setup.sh`、`secrets/` | v1：网关 + agent，见 [docs/v1.md](docs/v1.md) |

## 开发和测试

需要 Node.js 24.9 或更高、pnpm 10；Docker 只在部署和容器级验证时需要。

### 单元测试（不需要 Docker，不花 token）

```bash
pnpm install
```

```bash
pnpm test
```

测试用一个假的 agent（按 dsh 的线上格式应答）连进网关，覆盖：配对和鉴权、离线排队后送达、卡片多端显示且先答者生效、断线答卡后重新送达、按游标补发、abort、凭证吊销、网关重启后数据还在。
附件的测试：上传鉴权、按文件头判断图片（扩展名是 .png 但内容不是图片的算普通文件）、文件名去掉目录、超过 20 MB 返回 413、图片内联和文件先存进容器、只有附件的消息、未知附件 id 被拒、旧 agent 镜像收不了文件时的送达失败提示、排队中的附件在网关重启后照样送达、旧数据库自动加列。
connector 的测试用一个假的 Google：授权链接的参数、伪造或重放的 `state` 被拒、PKCE 校验、refresh token 在数据库文件里是密文、只有 agent 凭证能取 token、并发刷新只刷一次、授权被撤销后变成 `expired`、断开时吊销、日志里没有 token、用户拒绝授权、授权后查不到账号时吊销刚拿到的授权；工具权限的默认值、修改、非法值、旧授权标成 `outdated`、断开后设置还在；导入自己的 OAuth 客户端（只收桌面应用类型、文件 mode 600、重启后还在、换客户端时吊销旧授权、移除）和粘贴跳转地址完成授权。
模型设置的测试：`config.json` 导入（key 交给 agent 后从文件删掉，交接只发生一次；文件没变时设备的修改保留；改了文件再导入；坏文件不影响现有设置），按 agent 的模型目录校验模型和推理强度，`revision` 冲突返回 409，换模型时重启运行时并带上新的推理强度，回复中途的修改等空闲后生效，自定义端点下发给 agent，key 只转发不落盘、不进日志，agent 拒绝的模型自动回滚，运行时用的模型不对时自动重启，旧 agent 镜像照常工作。
全部显示 `✔` 即通过。
端到端的测试：中间人、篡改、重放、乱序、官方测试向量，中继和日志里没有明文；网站密钥和凭据卡片（值不进事件和日志）。

### 容器级验证

改了 circle-agent 的 Dockerfile 或入口脚本，或者本仓库的 home、中继，按上面的「更新」重建后跑 `../circle-agent/scripts/check-isolation.sh circle-e2e-agent-1`，再用一台设备发一条消息。

## 客户端协议速览

设备和 home 说的就是这套协议；端到端时每个请求都走加密通道。完整定义在 [protocol/src/index.ts](protocol/src/index.ts)，文字版在 circle-docs/architecture.md 的「客户端协议」一节。

| | |
|---|---|
| `GET /v1/info` | 服务身份、`serverId`、版本 |
| `POST /v1/pair` | 设置码 → 设备凭证 |
| `GET /v1/devices`、`DELETE /v1/devices/:id` | 设备管理 |
| `GET /v1/history?since=&limit=` | 翻历史 |
| `POST /v1/attachments?name=`、`GET /v1/attachments/:id` | 上传附件（请求体是文件，最大 20 MB）、下载附件 |
| `GET /v1/connectors`、`POST /v1/connectors/:id/connect`、`DELETE /v1/connectors/:id` | connector 状态（含每个工具的权限）、开始授权、断开 |
| `PUT /v1/connectors/:id/tools/:tool` | 改一个工具的权限：`allow` / `ask` / `deny` |
| `PUT`、`DELETE /v1/connectors/:id/oauth-client` | 导入或移除用户自己的 OAuth 客户端（Google Cloud 下载的 JSON，只收「桌面应用」类型） |
| `PUT /v1/connectors/:id/watch` | Gmail 的「主动查看新邮件」开关和间隔 |
| `POST /v1/connectors/:id/finish` | 浏览器和 home 不在同一台机器时，粘贴授权后跳到的地址来完成授权 |
| `GET /v1/plugins`、`PUT /v1/plugins/:id`、`PUT /v1/plugins/:id/tools/:tool` | agent 自带插件（文献、日程）的列表、开关、每个工具的权限；插件从 `GET /v1/agent/plugins` 读取并执行 |
| `PUT/DELETE /v1/plugins/:id/keys/:name` | 插件的外部服务 key（比如文献的 OpenAlex），和模型的 key 一样转给 agent 的凭证库，网关不保存 |
| `GET /v1/reminders`、`POST /v1/reminders`、`PATCH /v1/reminders/:id`、`DELETE /v1/reminders/:id` | 提醒事项（日程）；agent 入口上同样的接口在 `/v1/agent/reminders`，给 `@circle/dsh-reminders` 插件用 |
| `GET /v1/settings`、`PATCH /v1/settings` | 模型设置：模型、推理强度、自定义端点、各家 key 的状态；改的时候带上 `revision`，过期了返回 409 |
| `PUT /v1/settings/credentials/:name`、`DELETE …` | 设置或删除一个 key：原样转给 agent 的凭证库，网关不保存、不记日志，只返回状态 |
| `GET /v1/models` | agent 能用的供应商和模型（含价格、上下文长度、可选的推理强度） |
| `GET/POST /v1/secrets`、`PUT/DELETE /v1/secrets/:id`、`POST /v1/cards/:id/credential` | 网站密钥、回答凭据卡片；只在 home 模式（`features` 里有 `secrets`） |
| `WS /v1/browser` | agent 浏览器的实时画面，以及用户接管时的输入（功能 `browser-input`）；只在 home 模式 |
| `GET /v1/papers`、`GET /v1/papers/:id/pdf`、`GET /v1/papers/documents/:kind/:name` | 文献库（只读）：论文列表、PDF、笔记和译文；agent 入口上用 `PUT` / `DELETE /v1/agent/papers/…` 写入，给 `@circle/dsh-papers` 插件用 |
| `GET /v1/oauth/callback` | 提供方授权后浏览器跳回的页面 |
| `POST /v1/connectors/:id/connect` 带 `{ redirectUri }` | 端到端连接时，Google 跳回设备本机（只接受 `http://127.0.0.1:<端口>/…` 这类地址），设备再把跳转地址交给 `POST /v1/connectors/:id/finish`，和手动粘贴走同一个接口 |
| `WS /v1/client` | `hello` → `ready` + 补发事件，之后实时推送 `event` / `agent` / `reminder` / `reminder_deleted` / `settings` |

## 环境变量

**compose**（写进 `.env`，见 [.env.example](.env.example)）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `RELAY_PORT` | `8090` | 中继在本机的端口。改了要一起改下一项 |
| `CIRCLE_RELAY_PUBLIC_URL` | `http://127.0.0.1:8090` | 设备访问中继的地址，写进配对码 |
| `CIRCLE_AGENT_IMAGE` | `circle-agent:e2e` | agent 镜像 |
| `CIRCLE_AGENT_DATA_VOLUME`、`…_WORKSPACE_VOLUME`、`…_KEYS_VOLUME` | `circle-e2e_agent-data`、`…-workspace`、`…-keys` | 数据卷的名字 |
| `CIRCLE_MODEL` | `openai/gpt-6-luna` | 还没有任何设置时的模型 |
| `TZ` | `Asia/Singapore` | 时区 |

**中继**（`circle-relay`）：

| 变量 | 默认（compose 里） | 说明 |
|---|---|---|
| `RELAY_HOST` / `RELAY_PORT` | `127.0.0.1:8090`（`0.0.0.0:8090`） | 唯一的入口：设备 `/v2/device`、`/v2/pair`，agent `/v2/agent` |
| `RELAY_DATA_DIR` | `./data`（`/data`） | 已登记的租户 agent 和配对过的中继设备（SQLite） |
| `RELAY_AGENT_TOKEN`、`RELAY_AGENT_TOKEN_FILE` | —（共享卷里的文件） | 预置的 agent 凭证（单用户模式下文件不存在时自动生成；支持逗号分隔多个） |
| `RELAY_MULTI_TENANT` | — | 设为 `1` 时启用多租户模式，无需启动时预置 agent 凭证 |
| `RELAY_ADMIN_TOKEN`、`RELAY_ADMIN_TOKEN_FILE` | — | 开启内网租户管理接口 `/internal/agents`（文件不存在时自动生成 `cadm_…` 凭证，注意反向代理必须拦截公网对 `/internal/*` 的访问） |
| `RELAY_JWT_PUBLIC_KEY`、`RELAY_JWT_PUBLIC_KEY_FILE` | — | 可选：circle-server 签发账号令牌的 Ed25519 公钥（支持 PEM、JWK 或 JWKS JSON）；设置后 `/v2/pair?agent=<id>` 要求携带含该 `id` 的有效 `EdDSA` JWT（`Authorization: Bearer <jwt>` 或子协议 `circle.jwt.<jwt>`） |
| `RELAY_REQUIRE_DEVICE_JWT` | — | 设为 `1` 时，`/v2/device` 除验证中继设备凭证外也要求携带有效账号 JWT |

### 多租户管理与 circle-server 对接接口

启用 `RELAY_ADMIN_TOKEN`（或 `RELAY_ADMIN_TOKEN_FILE`）后，`circle-server` 可在内网通过 `Authorization: Bearer <adminToken>` 动态管理租户 agent（免重启实时生效，数据库仅保存凭证的 SHA-256 哈希）：

- `POST /internal/agents`：
  - 传 `{ label? }`：由中继生成并返回 `{ agentId, agentToken, label }`（`agentToken` 仅返回这一次）；
  - 传 `{ agentId, tokenHash, label? }`（或 `{ agentId?, agentToken, label? }`）：注册由 `circle-server` 自行签发的凭证（`tokenHash` 为 64 位十六进制 SHA-256），返回 `{ agentId, label }`。
- `GET /internal/agents` / `GET /internal/agents/:id`：查询租户列表或单个租户的实时在线状态（`online`、`activeDevices`、`connectedDevices`、`lastSeenAt`，不含任何密钥）。
- `DELETE /internal/agents/:id`：即时吊销该租户并断开其当前在线的 agent 与设备连接（设备收到关闭码 `4005`）。
- 容器内运维命令：`circle-relay agents`、`circle-relay agent-add [label]`、`circle-relay agent-revoke <agentId>`。

**home 模式**（在 agent 容器里，大多由 circle-agent 的入口脚本设好；其余变量和 v1 共用，见 [docs/v1.md](docs/v1.md#环境变量)）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `CIRCLE_RELAY_URL` | — | 中继的 agent 入口，例如 `ws://relay:8090/v2/agent`。设了它就是 home 模式 |
| `CIRCLE_RELAY_TOKEN`、`CIRCLE_RELAY_TOKEN_FILE` | — | 连中继的凭证 |
| `CIRCLE_E2E_DIR` | `<GATEWAY_DATA_DIR>/e2e` | agent 的身份私钥和配对过的设备 |
| `CIRCLE_PAIRING` | — | `always`：每次启动都打印配对码 |
| `GATEWAY_CONFIG_FILE` | —（`/run/circle-config/config.json`，即 `./config/e2e/config.json`） | 可选：用文件填模型和 key 的初值，格式见 [config.example.json](config.example.json)；key 交给 agent 后会从文件里删掉 |
| `CIRCLE_BROWSER_ADMIN_SOCKET` | — | browserd 的 admin socket，有它才有网站密钥和浏览器画面 |

`circle-chat` 读 `CIRCLE_CHAT_CONFIG`（默认 `~/.config/circle/chat.json`）；连 v1 时还读 `CIRCLE_GATEWAY`。

## 已知限制 / 下一步

端到端：

- Gmail 授权的回调是 home 的本机地址（`http://127.0.0.1:端口`）：浏览器在别的机器上（手机、Docker 部署）时要把跳转后的地址粘贴回 Circle。
- 没有推送。
- Noise 这一层是自己实现的，有官方测试向量和互通测试，没有第三方审计；会话内不换密钥，重连才换。
- 模型的工具读得到模型 API key（同一个系统用户）。其他隔离的边界见 [circle-docs/browser-secrets.md](../circle-docs/browser-secrets.md) 第 4、5 节。

两种方式都有：

- **休眠容器唤醒**未做：中继已支持多租户动态签发、吊销与账号 JWT 校验，但唤醒托管休眠容器（`waking` 状态）待接入 circle-server。
- 设备凭证长期有效，没有 access / refresh 两段式；吊销是即时的。
- v1 的配对只有设置码一种；端到端用配对码，已配对的设备可以生成。
- 没有逐 token 的流式输出：dsh 的 SDK 协议按步骤给出完整的 assistant 消息。
- `subagent.*`、`session.query.completed`、dsh 自己记录的 `user/message`（比如 goal 回合）还没有映射成事件。
- 用户消息的 `delivery: steer` 去掉了：dsh 的 SDK 协议没有对应接口，运行中发的消息会排在当前回合之后。
- 历史只增不减，没有清理策略。附件内容也存在 SQLite 里，同样不清理；上传了但最后没发出去的附件也会留着。
- connector 授权的加密密钥和数据库在同一个卷里，只能防"数据库文件单独泄露"；多租户模式下应该交给 circle-server 的 vault 或 KMS。
- 容器能拿到带 `gmail.modify` 权限的 access token。工具权限只约束模型通过工具做的事；容器被攻破时，可以绕过它直接调 Gmail API。要更严，就让网关代办写操作并在网关上审批。
- 网关的 connector 目录里写着每个工具的名字和默认权限，要和 circle-plugins 里插件的 `TOOLS` 表保持一致。
- 授权进行中的状态（`state`、PKCE verifier）只在内存里，网关重启后要重新点"连接"。
