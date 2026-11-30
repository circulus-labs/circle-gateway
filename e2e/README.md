# @circle/e2e

设备和自己的 agent 之间的端到端加密：身份密钥、配对码、Noise IK 会话。网关只转发密文。
设计见 [circle-docs/e2e-relay.md](../../circle-docs/e2e-relay.md)。

agent-host（Node）和 client-core（Tauri 的 webview、以后的浏览器）共用这一份代码，所以只依赖纯 JS、经过审计的 `@noble/*`，不用 Node 的 `Buffer` 和原生模块。

## 内容

| 文件 | 内容 |
|---|---|
| `src/noise.ts` | `Noise_IK_25519_ChaChaPoly_BLAKE2b`，只实现这一个模式（Noise 规范 rev 34） |
| `src/channel.ts` | 握手两条消息里的载荷（设备的 hello、agent 的 welcome），以及握手后的 `SecureChannel`：任意大小的消息拆成不超过 64 KB 的 Noise 帧，按顺序重组；坏帧、重放、乱序都会让通道失效，双方重连后重新握手 |
| `src/pairing.ts` | 配对码 `circle://pair?v=1&g=<网关>&a=<agent id>&k=<agent 公钥>&s=<一次性密钥>`；一次性密钥放在握手第一条消息的加密载荷里，网关看不到 |
| `src/identity.ts` | 身份密钥和给人比对的指纹（`XXXX-XXXX-…`，8 组 4 个 base32 字符，160 位） |

## 为什么自己实现 Noise IK

- holepunch 的 `noise-handshake` 在 Node 里用 `sodium-native`，但在浏览器里会换成 `sodium-javascript`，后者最后一次发布是 2022 年。client-core 就跑在 webview 里，所以不用它。
- 这里只有一个模式、一套算法，约 200 行，全部建在 `@noble/curves`（X25519）、`@noble/ciphers`（ChaCha20-Poly1305）、`@noble/hashes`（BLAKE2b、HMAC）之上，不自己实现任何密码学原语。
- 正确性用两种独立的方式检查：cacophony 的官方测试向量（握手和传输消息逐字节一致），以及和 `noise-handshake` 双向互通（它作为开发依赖，只在测试里用）。

## 演示

```bash
pnpm build && node examples/demo.mjs   # 配对、对话，网关看到的只有密文；再演示网关冒充 agent、篡改、重放都会失败
```

## 测试

```bash
pnpm test           # 测试向量、互通、模拟网关做中间人 / 篡改 / 重放 / 乱序、分块、配对码
pnpm test:browser   # esbuild 打成浏览器包，在无头 Chrome 里跑测试向量和一次完整会话（macOS 默认路径，别处用 CHROME_PATH）
```

测试向量来自 [cacophony](https://github.com/haskell-cryptography/cacophony/blob/master/vectors/cacophony.txt)，只保留了 `Noise_IK_25519_ChaChaPoly_BLAKE2b` 一组，放在 `test/fixtures/`。
