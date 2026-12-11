# K3.1 Pro code review — 0.3.1 只读更新检查与中性默认值

- 日期：2026-12-11
- 被审对象：`main` HEAD `7e16297`；复核基线 `6210a92..7e16297`（基线 tree 与已 prune 的旧对象相同）。
- 增量范围：完整 diff 共 20 个文件、+765/−44；覆盖 C（只读检查更新）与 D（空默认工作区、代号中性化、0.3.1 文档/版本）。
- 复核方：Kimi A · K3.1 Pro（`kimi-a/k3.1-pro`），独立只读子代理；以实际代码和独立探针为准，不把注释当作实现。
- 环境：macOS arm64，Node `v22.22.3`，npm `10.9.8`；所有 npm 命令使用 `npm_config_cache=/tmp/dsh-npm-cache`。
- 工作树：复核前 tracked 工作树和暂存区干净，只有既有的 3 个未跟踪 handoff/审批/回执审计文件；本文件是本次唯一新增写入。

## 逐项实测结果

| 项目 | 实测结果 |
| --- | --- |
| 完整 `npm_config_cache=/tmp/dsh-npm-cache npm run check` | syntax **PASS（13 files）**；tests **259 total / 258 pass / 1 fail**；package **0 problems**；hygiene **71 text files / 1 finding**；最终 `FAILED tests, hygiene`，exit 1，不能记作 `OK`。 |
| 关键用例 `node --test test/update-check.test.mjs test/client.test.mjs test/api.test.mjs test/config.test.mjs` | **93/93 pass、0 fail**：update-check 12、client 48、api 12、config 21；使用同一 npm cache 环境。 |
| 完整检查的唯一失败 | 既有未跟踪审批文件第 13 行触发 `session-id` 规则；该文件不在本轮 diff，也不是 npm 包内容。用 `scanRepository()` 的命中按 `git ls-files` 过滤后，**tracked 文件 0 findings**。按任务边界未修改该审计文件。 |
| 增量空白检查 | `git diff --check 6210a92..7e16297` 通过。 |
| 打包证据 | 完整检查中的 `npm pack --dry-run` 通过，24 个文件；运行时新增模块被覆盖，审计目录不进入包。 |
| 按需与成功缓存独立探针 | 真实 `mount()` 后等待一个事件循环，fetch 调用 **0**；同一 mounted router 连续两次 GET，均 200，第二次 `cached:true`，真实 fetch 总共 **1** 次。 |
| 原生 body 超时独立探针 | 用本机 loopback 流式 HTTP 响应（非 GitHub）让 body 保持打开，约 **44 ms** 返回 `update_check_timeout`；说明标准 Node fetch 的 signal 能覆盖 body 读取。 |
| D 的显式规则独立探针 | `validateAndMerge`、`sanitizeConfig`、文件保存后新 `FileConfigStore` 重载均保留显式 project 规则；空默认值不会被用来覆盖它。 |

## 逐项复核

### 1. 网络、SSRF、Release URL 与 DOM

- [src/update-check.js:121-159](../../src/update-check.js#L121-L159) 的 endpoint 由校验过的 `owner/name` 和固定 `https://api.github.com` 组成；[index.js:520-528](../../index.js#L520-L528) 从常量仓库地址取得 repo，配置、`force` 查询参数和 Release 字段均不能改写请求 host。`redirect:'error'`、HTTPS、`Accept` 和 UA 合理；请求头没有凭据、Cookie 或会话数据。
- [src/update-check.js:93-105](../../src/update-check.js#L93-L105) 对候选链接要求 https、精确 `github.com` hostname、本仓库 `/releases/` 前缀，并拒绝 userinfo/query/hash；不符合时由 tag 重建规范 URL。独立 mock 覆盖了外站、异仓库、非默认端口、query 和 `javascript:` 输入：除“同 host 非默认端口仍被保留”这一硬化边界外，没有发现可跳到任意主机或 `javascript:` 的路径。请求显式设置 `redirect:'error'`，代码没有自定义跟随逻辑。
- Release 响应没有另验 `repository` 字段，但仓库归属由固定 endpoint 和上述 URL 回退约束保证；未形成 SSRF 或外站链接绕过。响应 tag 有长度/字符边界，`name` 截断，时间戳经有限性检查。
- [client.js:3353-3365](../../client.js#L3353-L3365) 使用 React 文本/属性节点，没有 `innerHTML` 或 `dangerouslySetInnerHTML`；链接带 `target:_blank` 与 `rel:noreferrer noopener`。远端字符串不会拼接成 HTML，未发现 XSS/属性注入路径。客户端信任宿主已清洗的 `href`，相关负例测试仍不足，见 P1-7。

### 2. 缓存、single-flight 与错误 HTTP 映射

- [src/update-check.js:214-236](../../src/update-check.js#L214-L236) 成功缓存 10 分钟、失败缓存 60 秒、精确到期边界和 `force` 绕过均有实现；普通并发请求只发一次 fetch。成功值清失败缓存，失败按 `UpdateCheckError` 分类，未发现内部路径进入客户端错误消息。
- [src/http.js:289-345](../../src/http.js#L289-L345) 只注册 GET，`force=1` 才为真；[index.js:529-535](../../index.js#L529-L535) 将分类错误统一映射为 502。404、403（限流/拒绝）、429、5xx、坏 JSON、坏 tag、断网和超时的现有断言均通过，502 与分类码的设计自洽。
- 但 failure 检查位于 `inflight` 检查之前：已有失败缓存时，即使一个 `force` 请求正在进行，普通调用仍立即得到旧失败而不是合并到该请求。普通无 force 的 single-flight 正常，这个 force 边界见 P1-6。
- 无全局 fetch 的 mounted host 不会挂载崩溃，但实际返回 `update_check_network` 而非 `update_check_unavailable`，见 P1-1。

### 3. 版本比较

- [src/update-check.js:36-80](../../src/update-check.js#L36-L80) 对普通 `v` 前缀、核心数字、稳定版/预发布和数字/字符串预发布顺序的常规用例正确；独立测试未发现对当前稳定版 `0.3.1` 的“假有更新”。
- 实现并非完整 SemVer：合法 build 元数据被拒绝（与“ignoring build metadata”注释相反），前导零和预发布段中的空标识（如 `alpha..1`）被接受，长数字预发布段用 `Number` 比较会丢失精度。实测 `parseVersion('1.0.0+build.1')` 为 `null`，而 `compareVersions('1.0.0-9007199254740992','1.0.0-9007199254740993')` 为 `0`（应为 `-1`），属于漏报更新/接受非法输入的边界问题，见 P1-3。

### 4. 客户端交互与文案

- [client.js:3783-3801](../../client.js#L3783-L3801) 的 update 状态独立于配置草稿；[client.js:4235-4250](../../client.js#L4235-L4250) 只有按钮回调调用 `/update-check`，ref 防重入，按钮在 checking 时 disabled，失败后状态可再次点击。打开设置页不发更新请求、成功链接和限流后恢复的桩用例通过，且第二个用例使用独立 world 与调用计数等待，未见网络 mock 泄漏到真实 GitHub。
- 但客户端“再次检查”没有传 `force`；宿主失败缓存未到期时，立即重试只会重读同一个失败。现有限流恢复用例的后端 stub 没有这层缓存，因此不能证明真实宿主上的立即恢复，见 P1-4。
- [client.js:3367-3373](../../client.js#L3367-L3373) 把 GitHub 网络错误映射为“插件服务不可达”的通用 `error.network`，病因文案不准确；timeout/refused/bad_response/failed/unavailable 走宿主英文 message 的通用失败模板，中文界面并非所有错误码都有对应中文化文案，见 P1-5。
- 页签切换保留组件状态，成功结果可由宿主缓存再次返回；真正卸载再挂载后的展示状态、重复点击/进行中竞争、恶意链接和各错误码的客户端负例没有完整覆盖，见 P1-7。

### 5. D 行为变更、迁移与残留

- [src/config.js:76-104](../../src/config.js#L76-L104)、客户端 fallback 和 schema 都使用空工作区默认；matcher 对空表返回 `no-rules`，新用户/未保存规则的用户不会被监控。重置为空也有 API/native 测试。
- [src/config.js:628-642](../../src/config.js#L628-L642) 先清洗已存配置再合并候选，数组整体替换而不是用新默认值覆盖；上述独立探针证明显式规则保留。README 中英的“从 0.3.0 升级”准确告知依赖旧默认规则的用户需要补规则。
- 但现有测试没有一个直接模拟“旧版本已保存显式规则 → 新默认值启动/重载”的专门回归用例；不能以默认空数组测试冒充该迁移覆盖，见 P1-8。
- 当前实现、测试/fixtures、README 中英和 PLAN 的本轮改动已中性化；历史 `docs/relay` 审计文件仍有任务明确保留的旧代号，未修改它们。`CHANGELOG.md` 的“仓库不再包含内部项目代号”是过宽表述，应限定为当前实现/发布内容，见 P1-9。
- [docs/DETAIL.md:46](../DETAIL.md#L46) 的英文段仍声称保留单一默认规则，与空默认代码直接矛盾；中文段和 README 已正确，属于发布前必须修正但单独不造成代码安全阻断的文档问题，见 P1-9。

### 6. 测试质量与发布口径

- 新增测试对常规响应、请求选项、缓存 TTL、force、状态码和 URL 回退有实质断言；独立 world、计数等待和 finally 恢复全局 fetch 是有效的竞态/泄漏防护。
- 尚未覆盖：响应体字节上限、body 超时回归、无 fetch 分类、失败时 force、force 与缓存并发、build/前导零/长数字 semver、客户端重复点击/重开缓存/恶意 URL，以及所有错误码的中英文案。现有绿测试不能被视为这些场景的证明。
- README/CHANGELOG/DETAIL 的“按需联网、只展示不下载、成功缓存 10 分钟”与代码一致；README 的错误码总表尚未列出新增的 `update_check_*` 细则。文档中的历史全绿数字应理解为当时工作树检查结果；本次当前工作树实测并未全绿，见上表。

## P0

**无，p0=0。** 未发现支持运行环境下可改写到任意主机的 SSRF、重定向绕过、凭据/内部路径泄露、React HTML 注入或默认配置覆盖已保存显式规则的阻断路径。响应大小、无 fetch 分类、SemVer 边界、重试语义和文档问题保留为下列 P1；它们不能用现有弱覆盖冒充已闭合。

## 保留的 P1

1. **无 fetch 的错误分类被吞掉**（[index.js:525-527](../../index.js#L525-L527)、[src/update-check.js:161-164](../../src/update-check.js#L161-L164)）：wrapper 抛出的 `update_check_unavailable` 被总 catch 改成 `update_check_network`；真实 mounted 探针复现为 502/network。直接使用工厂且无 fetch 时还会在构造处抛 `TypeError`（[src/update-check.js:121-136](../../src/update-check.js#L121-L136)）。应先透传已有 `UpdateCheckError`，并明确公共工厂的降级契约。
2. **Release 响应读取缺少字节/硬超时边界**（[src/update-check.js:178-185](../../src/update-check.js#L178-L185)）：直接 `response.json()`，没有 Content-Length 或流式累计上限；5 秒 abort 是时间限制，不是内存/字节限制。标准原生 fetch 的 loopback body 探针通过，但不响应 abort 的自定义 body mock 在 signal 已 aborted 后仍 pending，模块本身没有独立的 deadline race。固定 GitHub endpoint 降低了现实暴露，仍应补有界读取、body 超时及超大 body 测试。
3. **SemVer 边界会漏报且接受非法形式**（[src/update-check.js:36-80](../../src/update-check.js#L36-L80)）：build 元数据被拒、前导零及预发布段内的空标识被收下、超过安全整数的数字预发布段比较相等；至少补规范解析和上述回归用例。
4. **失败后的“再次检查”在 60 秒内不真正重试 GitHub**（[client.js:4235-4250](../../client.js#L4235-L4250)、[src/update-check.js:214-220](../../src/update-check.js#L214-L220)）：客户端不带 `force`，而现有恢复测试的无缓存 stub（[test/client.test.mjs:629-638](../../test/client.test.mjs#L629-L638)、[test/client.test.mjs:1708-1724](../../test/client.test.mjs#L1708-L1724)）绕过了真实失败缓存。应明确“稍后重试”文案或提供受控 force，并接真实 checker 做测试。
5. **GitHub 网络错误文案指向了错误的故障对象**（[client.js:3367-3373](../../client.js#L3367-L3373)）：`update_check_network` 显示“插件服务不可达”，且其余 update 错误码在中文页主要显示英文宿主消息；应使用 GitHub 专用的中英映射。
6. **force 与失败缓存的并发合并不完整**（[src/update-check.js:214-236](../../src/update-check.js#L214-L236)）：force 请求 inflight 时，普通调用先命中旧 failure 并立即拒绝；若设计要求所有并发调用 single-flight，应先处理 inflight，并加该交错时序测试。
7. **客户端安全/生命周期负例不足**（[test/client.test.mjs:1693-1724](../../test/client.test.mjs#L1693-L1724)）：未证明重复点击只发一次、checking 禁止竞争、卸载再开后的缓存展示、恶意 href/文本和全部错误码的行为；测试 fixture 的 `VERSION` 也仍为旧值（[test/client.test.mjs:52](../../test/client.test.mjs#L52)）。URL 的非默认端口/tag 一致性亦未作负例覆盖，不能以当前正向链接断言代替。
8. **显式规则迁移缺少专门回归测试**（[test/config.test.mjs:208-232](../../test/config.test.mjs#L208-L232)）：代码和本次独立探针支持“已保存显式规则不受影响”，但应把旧配置含显式 workspaces 的启动、保存和新实例重载固定下来。
9. **文档仍有过时/过宽表述**（[docs/DETAIL.md:43-55](../DETAIL.md#L43-L55)、[CHANGELOG.md:27-38](../../CHANGELOG.md#L27-L38)）：英文 DETAIL 未同步空默认且漏列更新检查，CHANGELOG 的“仓库不含旧代号”未排除审计历史；README 的错误码表也未列 update 分类细节。历史审计文件按授权保持不变，只修正文案范围。

## 当前工作树的发布检查边界

本次完整 `check` 的失败来自既有未跟踪审计审批文件，而非本轮 tracked 增量；不能把它写成 259/259 或 hygiene 0。实际 tag/Release 前应在不含该工作树噪声的干净 tracked checkout 中复跑，或由用户另行决定如何处理审计文件；本次未对其做任何修改。此项是发布操作门槛，不计入本轮代码 P0。

## 操作边界确认

未 stage/commit/tag/push，未创建 Release 或执行 npm 发布，未改 profile/插件，未重启或热挂载宿主，未修改任何 tracked 文件或 `docs/relay` 下既有文件；只新建本复核记录。更新检查测试均使用 mock；唯一流式 body 探针使用本机 loopback，未请求真实 GitHub。

**仅代码复核通过，发布仍需用户确认。** 上述 P1 和当前工作树检查边界不应被隐藏；发布前应先消除工作树检查噪声并复跑，tag、Release 或 npm 决策仍需用户确认。

## 第 2 轮（P1 修复复核）

- 复核对象：HEAD `f91391a`，父提交 `7e16297`；本轮 delta 为 9 个文件、+206/−34。复核方仍为 Kimi A · K3.1 Pro（`kimi-a/k3.1-pro`），只读。
- 环境沿用第 1 轮：macOS arm64、Node `v22.22.3`、npm `10.9.8`、`npm_config_cache=/tmp/dsh-npm-cache`。
- 第 1 轮的工作树 hygiene 噪声已由 lead 在既有审批审计文件中修正；本轮没有修改该文件。第 2 轮完整检查已不受其影响。

### 第 2 轮实测

| 项目 | 实测结果 |
| --- | --- |
| `npm_config_cache=/tmp/dsh-npm-cache npm run check` | syntax **PASS（13 files）**；tests **264/264、fail 0**；package **0 problems**；hygiene **72 text files / 0 findings**；最终 **OK**。 |
| `node --test test/update-check.test.mjs test/client.test.mjs test/api.test.mjs test/config.test.mjs` | **98/98、fail 0**：update-check 15、client 49、api 12、config 22。 |
| 增量检查 | `git diff --check 7e16297..f91391a` 通过；`npm pack --dry-run` 在全量检查中通过，24 个文件。 |
| 无 fetch 独立探针 | 工厂可构造，调用时得到 `update_check_unavailable`；不再构造即抛或误报 network。 |
| mounted force 独立探针 | 首次限流为 502，普通重试仍读失败缓存，`?force=1` 后返回 200 / latest `9.9.9`；底层 fetch 共 2 次。 |
| deadline/定时器独立探针 | 快速成功与 stalled body 两条路径均清理计时器（活动计时器 0）；stalled 路径返回 `update_check_timeout` 且观察到 abort。 |

### 九项 P1 逐条复核

1. **无 fetch 分类：闭合。** [src/update-check.js:142-156](../../src/update-check.js#L142-L156) 允许缺失 fetch，[src/update-check.js:170-173](../../src/update-check.js#L170-L173) 调用时返回 unavailable；[src/update-check.js:201-204](../../src/update-check.js#L201-L204) 先透传 `UpdateCheckError`。新增 mounted 测试和本轮独立探针均符合。
2. **body 上限/超时：部分闭合，保留非阻断 P1。** [src/update-check.js:178-229](../../src/update-check.js#L178-L229) 的 deadline race 已覆盖不响应 abort 的 body，成功/超时清理也经独立探针确认；声明超大和 ASCII 实际超大会返回 `update_check_bad_response`。但实际限制仍是 `response.text()` 完成后的 `text.length`，不是流式字节上限：无 `content-length` 时，合法 JSON 的 `name` 含约 60 万个 `é`，实测 **600111 字符 / 1200111 UTF‑8 bytes 仍返回 ok:true**，超过 1 MiB。声明超大提前拒绝时还实测 `signal.aborted:false`、未调用 `text()`，没有主动 abort/cancel 响应体。现有“实际超大”用例使用非法 JSON，即使移除长度判断也会得到同一 bad_response，不能作为有效回归证明。
3. **SemVer：闭合。** [src/update-check.js:37-101](../../src/update-check.js#L37-L101) 现在接受并忽略合法 build，拒绝核心/数字预发布前导零与空标识，并用长度+字典序精确比较数字段；独立复测 `1.0.0+build.1`、前导零、空标识和 `9007199254740992`/`9007199254740993` 均符合预期。
4. **失败后重试：闭合。** [client.js:3394-3395](../../client.js#L3394-L3395) 在 error 状态传 force，[client.js:4250-4256](../../client.js#L4250-L4256) 生成 `?force=1`；测试记录 `[false,true]`，本轮 mounted 探针也证明真实 checker 的失败缓存被绕过。
5. **网络/错误文案：闭合。** [client.js:3380-3387](../../client.js#L3380-L3387) 对 network、timeout、refused、bad_response、unavailable 使用专用键；中英文字典键和占位符一致性测试通过，不再把 GitHub 断网写成插件服务不可达。未单独列出的 `_failed` 仍走通用失败文案，符合兜底语义。
6. **force/inflight 顺序：闭合于本次目标场景。** [src/update-check.js:259-283](../../src/update-check.js#L259-L283) 先合并 inflight 再读 failure；新增交错测试和本轮检查通过。另测已有新鲜成功缓存时，force 刷新期间普通调用仍可读缓存，这是既有缓存优先语义，不把它误报为失败。
7. **客户端交互/测试：部分闭合，保留非阻断覆盖缺口。** 重复点击只发一次、`updateForces=[false,true]`、`VERSION=0.3.1` 已补并通过（[test/client.test.mjs:52](../../test/client.test.mjs#L52)、[test/client.test.mjs:1710-1738](../../test/client.test.mjs#L1710-L1738)）。真正卸载/重开后的结果展示、恶意 href/文本、非默认端口/tag 负例及每个错误分支的渲染仍没有直接测试；代码审查未发现新的 XSS 路径，但不能以这两个正向/计数用例冒充完整覆盖。
8. **显式工作区迁移：闭合。** [test/config.test.mjs:234-246](../../test/config.test.mjs#L234-L246) 现在固定了显式规则经 `validateAndMerge`、文件保存、新实例重载仍保留，且该用例在关键测试中通过。
9. **文档与发布口径：闭合。** README 中英已覆盖 0.2.x / 0.3.0 迁移及 502 `update_check_*`；[docs/DETAIL.md:45-55](../DETAIL.md#L45-L55) 已同步空默认和英文更新检查；CHANGELOG 已限定历史审计例外并写 15 例。全量 hygiene 72/0 与文档口径一致。

### 第 2 轮仍保留的非阻断 P1

- **P1-2（实现 + 测试）**：将 body 限制改为真正的 UTF‑8 字节/流式累计上限，并在内容长度过大、非 200 或其他提前退出路径主动 abort/cancel；用合法的超限 JSON（含多字节字符）和 abort 断言替代当前非法 JSON 弱用例。位置：[src/update-check.js:206-229](../../src/update-check.js#L206-L229)、[test/update-check.test.mjs:185-207](../../test/update-check.test.mjs#L185-L207)。固定 GitHub endpoint、5 秒 deadline 和现有错误降级使其仍为非阻断资源加固项，未发现新的凭据泄露或任意主机请求。
- **P1-7（覆盖缺口）**：补客户端卸载/重开缓存语义、恶意链接/文本、全部错误码及 URL 端口/tag 负例；位置：[test/client.test.mjs:1693-1738](../../test/client.test.mjs#L1693-L1738)。当前实现仍使用宿主 URL 白名单与 React 转义，未观察到可直接利用的 XSS。

第 2 轮没有新增 P0；**7 项完全闭合，2 项部分闭合**。上述两项保留 P1 不影响本轮全量检查通过，也不改变“发布仍需用户确认”的边界。

### 第 2 轮操作边界

本轮只追加/编辑本复核记录，未改代码、审批、handoff 或其他 tracked 文件，未 stage/commit/tag/push，未创建 Release 或执行 npm 发布，未改 profile/插件，未重启或热挂载宿主。所有更新检查探针使用 mock；未请求真实 GitHub。

```yaml
verdict: READY
p0: 0
```
