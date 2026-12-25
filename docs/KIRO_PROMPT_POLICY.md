# Kiro 提示词策略与验收

## 行为契约

本策略只调整 Kiro 适配层的提示词组织，不改变公开请求/响应协议、认证、账号池、代理路由、工具执行、重试边界或收费数据。默认不注入固定身份或“禁止讨论 Kiro”等文案，不整体替换客户端 system，不强制所有写入都拆成微步骤。

- `KIRO_IDENTITY_PROMPT` 默认空字符串；显式配置才追加自定义文案。
- `KIRO_TOOL_DESCRIPTION_MODE=reference`：超过 9216 UTF-8 字节的工具说明完整移到逻辑 system 的工具文档区，字段内保留确定性的引用。`error` 返回 400，不提供静默截断模式。该字节值是适配层的保守字段预算，不是对所有 Kiro 端点限制的保证。
- 转移后的文档仍占输入空间。最终请求超出 `KIRO_MAX_PAYLOAD_BYTES` 时按现有规则返回 413；旧历史裁剪仍必须显式开启，不能裁剪当前输入、工具参数或系统区来掩盖超限。
- `KIRO_TOOL_SIZE_HINTS=true`：仅同时具备文件修改名称、文件上下文和内容参数信号的工具收到大小提醒。读取、搜索、任意命令、用户创建和数据库写入没有全局拆分指令。
- `KIRO_TOOL_ARG_SOFT_LIMIT_BYTES=16384`：UTF-8 字节参考目标，不是真实上游硬限制。保持小操作单次调用，不牺牲原子性，不改变工具文档的执行语义。
- `KIRO_THINKING_PROMPT_MODE=auto`：只有原生思考（模型常开，或显式 `thinking.type`）才替代兼容 XML；仅有 effort 字段不是思考已启用的证据。按 Kiro List-Available-Models 的模型 schema：opus-5、sonnet-5、opus-4.8/4.7/4.6、sonnet-4.6 允许 `thinking.type` 为 `adaptive`/`disabled`，客户端 `enabled`/`adaptive` 映射为 `adaptive`，`disabled` 原样发送，此时不注入 XML；opus-5.5、sonnet-5.5 只允许常开模式，不发送开关字段（与 Kiro IDE 一致），也不注入 XML；其余 Claude 模型仍走 XML，不向其他模型添加 Claude XML。2026-11-04 直连旧端点 `q.us-east-1.amazonaws.com` 实测：opus-5.5、sonnet-5.5、opus-5 不带 thinking 字段和 XML 时仍返回原生 `reasoningContentEvent`；sonnet-4.6 `adaptive` 在较难问题上返回原生思考，`disabled` 不返回思考；`disabled` 搭配 xhigh/max 正常返回，因此不像 Kiro IDE 那样把强度降为 high。客户端 `enabled` 的 `budget_tokens` 在原生路径上没有对应字段，只保留 effort。自适应兼容路径保留既有 XML 格式，并与结构化 effort 使用统一解析后的强度来源；XML 的旧兼容集合仍为 low/medium/high，更高档位保留在支持它们的结构化字段中，不凭空扩展 XML 协议。`legacy` 强制保留兼容 XML，`off` 仅关闭网关 XML；都不删除客户端已有指令或结构化 effort 和原生 thinking 字段。不保证 XML 数字是上游真实思考额度。
- Claude 强度来源优先级：`reasoning_effort` > `output_config.effort` > 活跃 `thinking.effort` > 既有模型默认值。空白字符串视为未设置；模型不支持的已知档位降到最近的较低支持档位（如 sonnet-4.6 的 xhigh 降为 high），未知值回退到 medium，不擅自选择下一来源。`thinking.type=disabled` 或没有启用思考时，嵌套的 `thinking.effort` 不会隐式启用控制。仅 XML 的旧模型也使用相同来源优先级。GPT 保留原有命名空间和禁用逻辑。
- Responses 的 `reasoning.effort` 与 Chat Completions 的 `reasoning_effort` 都由 Kiro 适配层按模型处理。`none` 表示关闭推理。支持原生开关的模型发送禁用标记，Grok 的静态映射发送 `reasoning.effort=none`。有动态能力定义时只发送模型声明的档位。普通 Claude 接口仍使用原有预算转换。
- `KIRO_TRUNCATION_RECOVERY=true`：仅在正常结束的纯正文响应被网关实际观察到 `max_tokens` 后记录摘要；只有匹配同一模型、客户端 system、工具定义、完整历史和可用用户/会话标识的下一条用户消息得到恢复说明。不增加假的助手确认、不制造 tool_result、不自动继续生成。

对于以 assistant 开头的恢复历史，只在上游协议需要时补最小的用户占位消息，不恢复旧身份前缀。历史和当前消息里的工具结果都对照前一个序列化助手轮次；孤立结果以带状态的文本保留，图片及其关联说明不丢失，有真实配对的结果仍作为 `toolResults` 发送。

## 截断与工具安全

记录按 Kiro 服务实例隔离，只保存 SHA-256 摘要和到期时间，最多 64 条，TTL 10 分钟；不保存生成文本或工具参数。通知可在同一个请求重试时重复查询，不消耗证据。最近助手轮次变更、过期、实例/账号切换或历史压缩后无法匹配，则不添加通知。

同一请求上下文与正文的后续纯文本重试若以 `end_turn` 或 `stop_sequence` 完整结束，会使对应旧截断记录失效。不清空其他用户/会话或不同正文分支的记录，不依据未知结束原因、取消或不完整响应清除证据。普通完成且没有待核对记录时，不计算整个请求的摘要，避免增加常规响应处理开销。

只有完整的 `message_stop` 以及可见正文才建立记录。没有显式上限信号的普通 EOF、思考-only 的最小空白文本、取消、中途断线、残帧和工具调用不建立正文截断记录。UTF-16 代理对跨流片段时，输出摘要仍等价于完整 UTF-8 文本。

工具参数继续在验证完成后才发出；残缺 JSON 和残缺事件帧仍然是 502 完整性失败。错误附上适用的恢复说明，但不修复参数、不假装工具已执行、不自动重放此前完成的调用。响应中的结束原因和 token 用量保持原样，通知只出现在匹配的后续请求中。

## 提示词优先级与去重

Kiro 适配层的逻辑 system 会按现有协议组织进用户输入/历史，多块文本之间插入段落分隔符，保留各块原文和顺序；添加 XML 或 Gateway 标签不代表取得真正的服务端 system 优先级。Kiro IDE 的 `/v1/responses` 顶层 `instructions` 属于不同接口，当前适配层不把它混入 `GenerateAssistantResponse`。仅对网关添加的完整文档/文案做精确去重，重试不会在输入对象里积累副本。超长工具名仍通过已有映射恢复到客户端名称，文档用相同的上游别名引用。

外部提示词文件是独立入口。`SYSTEM_PROMPT_MODE=append` 保留客户端 system；`overwrite` 仍是明确的全局覆盖配置，本策略不偷偷改变已部署的私有配置文件。示例文件采用 `append`，与服务默认值一致。

## 通过 Kiro OAuth 使用 Grok 4.7

选择 `claude-kiro-oauth` 渠道，使用 `grok-4.7` 作为模型名。默认的 `KIRO_REQUEST_API=create-response` 将对话发往 `https://runtime.{region}.kiro.dev/v1/responses`，不为 Grok 添加 Claude 思考标签。账号的系统字段开关已确认开启时，客户端指令进入 `instructions`。开关尚未返回或已关闭时，指令作为第一轮输入保留，生成请求无需等待开关查询。

使用 Responses 接口的最小请求示例

```json
{
  "model": "grok-4.7",
  "instructions": "用中文回答。",
  "input": "简述流式接口的工作方式。",
  "reasoning": { "effort": "high" }
}
```

`KIRO_DYNAMIC_MODELS=true` 可按账号读取模型能力。模型未声明请求的档位时，网关会尝试较低的可用档位。未指定推理选项时不主动添加推理参数。模型列表和文件支持情况最终由上游账号决定。

CreateResponse 可转换 PDF、CSV、DOC、DOCX、XLS、XLSX、HTML、TXT 和 Markdown。旧协议只转换 PDF、CSV、DOC、XLS、TXT 和 Markdown。Responses 使用 `input_file.file_data`，Chat Completions 使用 `file.file_data`，两者都支持 Base64 数据 URL 或带文件扩展名的纯 Base64。网关不会下载远程文件。附件与历史消息共用 `KIRO_MAX_PAYLOAD_BYTES` 预算。

## 上游参考与适用边界

以下为首次核查时保留、此次重新对照的公开源码快照，不声称是仓库当前最新版本。参考设计不等于复制默认值，也不能代替本项目的回归测试和真实端点验收。

| 项目 | 固定快照 | 对照内容与取舍 |
| --- | --- | --- |
| `Quorinex/Kiro-Go` | `f8f6071c9298a4266ad3e0c7e483d4a2510cbcaf` | 对照请求转换中的 XML 思考启用；不照搬超大预算或整体系统提示词替换。 |
| `jwadow/kiro-gateway` | `a5292ca04c7c6231e0b47673ac3f981f5a706e1e` | 参考长工具说明转移、XML 兼容和有证据的截断恢复；不照搬强制英文思考等额外行为指令。 |
| `Wei-Shaw/sub2api` | `9c2cca9e627291bc719bada3d57de23b625a4180` | 对照 Claude OAuth 的可配置提示词改写；不将其身份包装视为 Kiro 的原生思考协议。 |
| `QuantumNous/new-api` | `7de10f2c602b50122017556e8a09cb7c488c273c` | 对照渠道级 system 前置/合并与开关，不照搬全局身份覆盖。 |

此次发现的强度丢失和旧截断标记残留是本项目新增组合逻辑的缺陷，不能因为参考过上游就视为正确；已分别添加回归测试。原生 thinking 与 effort 的职责还通过 Claude 官方说明交叉核对，但未把该说明当作 Kiro 端点支持某个字段的证明。

## 本地验证与上线 A/B

本地测试覆盖身份默认关闭、指令保留、UTF-8 边界、工具说明尾部、稳定引用、缓存点、工具别名、输入不可变、预算拒绝、条件性提示、思考模式和截断证据隔离，并复用原有 CRC、流式、取消、工具参数完整性、图片和代理回归测试。

验证命令（不启动真实账号服务）：

```sh
npm test -- --runInBand --testPathIgnorePatterns tests/api-integration.test.js
```

`tests/api-integration.test.js` 需要另行启动真实 API 服务并配置对应渠道，不能把未运行的线上集成验收算作通过。

上线时用同模型、同任务集比较：

1. 保留客户端指令，关闭大小提醒和恢复通知；
2. 仅开启大小提醒；
3. 再开启证据驱动的恢复通知；
4. 分别验证 `auto` 与确实需要的 `legacy` 思考路径；`auto` 已对有原生思考控制的模型停用兼容 XML，`off` 只影响仍走 XML 的旧模型。

保持长工具说明不丢失；记录任务完成率、产出测试通过率、工具格式错误率、首个可见输出时间、总耗时和真实 token 用量。不要以思考文本更长、身份自述或模拟预算数字证明底层模型能力提升。

这些本地测试不代表已验证真实 Kiro 的模型能力、具体端点字段支持、工具成功执行或生产性能改善。
