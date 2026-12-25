# AISPG 额度监控插件 · 更新交接（已暂停）

> 暂停于 2026-12-26。本次要求是「更新交接文档然后暂停任务」。没有安装、启用或替换正在使用的插件，没有重启、改写用户 profile、注入页签、提交或推送。下面区分**已核对事实、已有草稿、待完成/未实测**，不要把草稿或目标设计当成可交付成品。

## 1. 目标、范围与此前状态

- 工作根：本交接文档所在目录 `aispg-quota-plugin`（`D:\Dirtywork\aispg-quota-plugin`）。这是本次新建的**本地开发、测试草稿**，不是运行中的安装。
- 目标站点：<https://chen.fengyunshaohua.us.ci:8443/>，用户在本对话中补充确认。是 AISPG 的专属中转网关。
- 运行中的 DSH：Desktop `2.0.27-next`，安装包 `@deepseek-ai/dsh` 为 `0.3.0-rc.1`，当前本地 Web GUI `http://127.0.0.1:54197`；该端口访问时需要 Host 会话，不能当作匿名 API。
- 原本的旧插件 `C:\Users\2403\.dsh\plugins\dsh-aispg-quota-widget\` **尚未替换**。旧版是 `package.json` 名称 `dsh-aispg-quota-widget`、版本 `0.1.0`，靠 `file:` 行从 profile patch 挂载，不是 DSH 原生可管理的本地 bundle。
- 在插件管理器检查时只看到基础与其他已选 bundle/原生客户端行，未见旧 quota 行处于 `active`。配置里存在旧行不等于插件运行成功。**未取得旧版正常加载或可用状态的证据**，不要把原生加载问题归因于 AISPG 站点变化。
- DSH 插件与 client/server API 的依据来自安装目录：`C:\Users\2403\AppData\Local\Programs\DSH NEXT\resources\app\node_modules\@deepseek-ai\` 及 `dsh-doc` 技能中的 `plugin-development.md`、`host-plugin.md`、`ui-plugin.md`、`verification.md`。

## 2. 已核实的站点变化（实时读取）

### API

- 旧的假定：Bearer `AISTUDIO_API_KEY` 直接请求 `/api/status`，仅用账号 `topModels` 和 `requestsCount` 推测当日的扣减。旧配置还存在另一个不一致：`gemini-helium` 与某些历史/AI 请求里的 `gemini-4-hydrogen`。
- 本次经**网页同源读取**已登录状态，`GET https://chen.fengyunshaohua.us.ci:8443/api/status` 返回 `200`、`cache-control: no-store` 和 JSON。注意：这个 `200` 来自用户已登录的 Chrome 页签，**不是**匿名直取或仅用 API Key 成功的证据。容器内 Node 直取首页和旧 API 出现失败/超时；没有尝试绕过登录或用 Cookie 重放。
- 当前响应主要结构（示例日期 `2026-12-25`）：

  - `ok`, `tenantId`（本次读到 `friend`）, `tenantName`, `proxyRoute`, `routePolicy`, `model`, `accountCount`, `accounts`。
  - `quotaClock`：`day`, `timeZone: America/Los_Angeles`, `nextResetAt`（毫秒）, `serverNow`。重置是**太平洋时间 00:00**；示例 `nextResetAt=1798272000000`，即北京时间 12 月 26 日 16:00。夏令时不能写死 16:00。
  - 每账号包含 `accountId`, `email`, `status`（如 `ready` 或 `error`）, `sessionDead`, `g1Tier`（实际读到的账号为 `TIER1`）, `effectiveProxyRoute`, `dailyBucket`, `requestsCount`, `modelCounts`, `modelOutcomes`, `cooldowns`（`{model, until}`）, `lastError`, `history`。历史值是 `history[DATE].dailyModelCounts`。`sessionDead=false` 并不能表示可调度，`status=error` 时必须剔除该号。
  - 不能把统计历史里的峰值当现时额度，也不能把全部历史请求加进**当日**请求数。`dailyBucket !== quotaClock.day` 的旧号用量须隔离，不扣今日额度。
  - 响应含 `cookieNames` 等浏览器认证元数据；插件完全不需要这些字段，不能从原样响应持久化或传给 Client。

- 当次另在浏览器读取到「额度概览」界面显示为 `6 / 8` 可调度、8 个账号、今日 175 次请求、距换日倒计时、每 5 秒刷新。这只是当次 UI 快照，**不是**完成后的插件实测输出；账号额度仍在动态变动。
- 网页原生估算规则（从实际浏览器 DOM 看到的同页脚本）：

  - Pro 每号每日参考值：`gemini-4-neon=50`, `gemini-4-hydrogen=100`, `gemini-helium=100`, `gemini-3.8-flash=100`。不是已核实 Google 实际余额，也不是 `topModels` 峰值扣减。
  - 只有 `status === ready`、未 `sessionDead`、当日桶、且当日无该模型的未到期冷却时才计入该模型可调度额度；冷却的模型不能算容量，但同一账号未被冷却的其他模型仍可能可用。
  - 每号 `.modelCounts[model]` 是当日已用参考数。每号剩余 `max(0, 限额 - 已用)`；模型剩余是各可调度账号之和。容量为各可调度账号可估算的参考上限之和。没有明确限额或处于冷却的号不能当满额、也不能把未知余量计成 0。
  - 无 Pro 参考值的模型（若对 TIER1 计）使用同档账号当日/历史可用日峰值。历史保留了按日起始的记录；它的用量可参考，不能必然等价于今日的实际调度余量。自设方案与站点本地设置不同，标注为自设参考值。
  - 已停用 `4-argon` 一类模型，历史旧记录不纳入默认展示。模型的 Tier 也会影响估算，不能默认所有账号一律乘 Pro 额度。
  - 「约剩」和「预估」是**站点口径的参考值**，Google 未提供实时剩余；不要把 `capacity`/估算值写成真实余额，也不要将最大 `max(0, limit-used)` 之外的滚动窗口局限忽略。
  - 站点网页每 5 秒请求 `/api/status`，并有换日刷新与真实冷却倒计时。未来插件的默认轮询不等于该网站的主机端日历或固定成功响应。

### 登录与前端

- 匿名访问会进 `登录 · AISPG`；同登录域访问时网关登录态返回实际控制台，页面已改成 `AISPG // 专属中转网关`，同一页内有接口配置、账号导入/测活、`/api/status`。未调用重新生成 Key、修改路由、移除 Cookie、测活或任何副作用 API。
- 站点认证态来自已授权浏览器；前端页内嵌有站点 API key，本任务没有核出用于额度监控的凭据获取流程，**不要把这段 key、认证字段值或 Cookie 写到代码、测试或交接文档**。
- 该站点是独立域名，DSH 的认证 Cookie 不会被浏览器带到它；额度扩展要设计可用同时不泄露认证的方式。不要将 provider 凭据传给 Client，不要靠复制 cookie、放宽 CORS、关闭 DSH 认证、读取本机凭证库绕过访问控制。

## 3. 本轮已有草稿（全部不是可安装成品）

```text
aispg-quota-plugin/
  HANDOFF.md                 本次暂停交接（本文件）
  package.json               v0.2.0 草稿，声明 bundle、main、./client、可打包文件
  index.mjs                  原型入口，仍需核对与新 Host 的匹配
  cordis.patch.yml           原始只声明一个旧式 entry；未验证与当前插件管理/自动发现服务兼容
  lib/common.js              新版模型与额度纯计算已做数项单元回归
  lib/connection.js          sanitizeSite 清洗器（部分限额状态/历史/tier 边界还需补审）
  lib/quota-input.js         同内容的冗余副本；应清理成单一权威实现
  lib/quota.js               仅再导出；不是第二个实现
  lib/host.js                试验性 Host，含未完成的远程方法/适配，不能当可工作服务
  client.js                  实验性原生 React 客户端，缺可靠自动发现/启动与条件校验，尚未装进 DSH
  assets/widget.js           多轮尝试的替代脚本（早先 ISOLATED/CSP 方案后来改写），**不是可直接使用的通用 React bundle**，当前入口并未接通
  assets/legacy-widget.js     原旧版脚本备份
  assets/legacy-index.mjs     原旧版 Host 备份
  test/host.test.mjs          原型测试，**仍有失败，且fixture需修正后才有回归意义**
  test/5.png                  登录成功站点的观察截图（仅为当时观测，不应当插件显示验证）
  lib/bundle-runtime.js       起初设计的第三方装包辅助，当前没使用
  lib/oauth.js, lib/site.js  早期草稿保留/误写，未接入，切勿使用
```

### 已有、可复用的确定成果

- `common.js` 新额度适配思路：使用当日 `modelCounts` 与 `/api/status` 的历史结构、筛选可调度/未冷却账号、按 Tier 区分 Pro 参考值、太平洋时间换日；历史非当日桶不扣今日额度、不并入当日请求数。
- 两个模型小回归通过：Pro 与 TIER0 混合、异常号剔除；日桶切换、冷却、unknown 不计满额、忽略 retired argon。已有修复的核心细节含『空参考份额不能虚增限额』『源配额模型列表和原输入保持隔离』『历史/日桶请求数一致』。但不能推介整个测试集。
- 未安装的临时浏览器站点同源读取获得当前数据，结构与规则如上，可继续用作真实样例参考；权限与账户数据均是用户已授权环境。
- 用户旧文件没有改动；桌面 UI 只打开过额外诊断 Chrome 页。诊断页签中一个站点页仍可能登录，但会随会话关闭，不作为永久凭据或监控保证。

## 4. 不可忽视的未完成工作

1. **暂停时最新端到端测试还没全绿。** 最近运行的是 `test/host.test.mjs`：3 通过、3 失败。失败包括：真实本地 HTTP 的 Host `status` 返回 503（后续直接调用证实旧版主要问题是解析字段/测试对象，而改版仍未逐项重新跑通）；input sync fixture 未符合缩小的清洗器；已改写静态 helper 后仍用旧测试断言。
2. 初始 Host draft 有大量试错，最新 `lib/host.js` 只保留了 `/api/status` fetch 和新的配置/输入骨架，**没有真正可用的 Client↔Host Remote 注册与持久化闭环**。不要以为 `package.json` 的 `./client` 或 `index.mjs` 声明等于已激活。
3. `client.js` 是新的原生侧栏/右栏 React 草稿：需先自测组件是否可加载、React 使用 `createElement`、右栏 `openTab('aispg-quota')`、CSS 主题是否匹配、页签显隐/后台真正暂停、完成/保存/重试/退出清理。不能凭目前代码宣称正常工作。
   - 已知问题：`QuotaBody` 内未用 `React.useEffect` 正确同步页签显隐（仅 `makeApp.install` 曾用）；还没有正式 Remote 注册，所以 `ctx.remote.call` 不存在，**启动必须保持暂停或隔离到不污染正在使用的 DSH**。
   - `client.js` 的部分 JSX 风格写作 `h()`，但调用动态组件时用了 `h(QuotaBody,{ref})` 等，需实际渲染回归。不要假定它已通过运行验证。
   - `openTab` 的 kind 必须与 `sidebarRightTabs.register` 匹配，入口按钮 id 要保持在 runtime 唯一；组件卸载和真实切换页签的订阅/自动刷新必须有真实测试。
   - 当前 CSS 全在 client.js 内部动态安装，撤掉应移除；应跟随 DSH 原生表面设计，不要修改其他插件 DOM/CSS。
4. `assets/widget.js` 不是需要的原生入口，含有几版不完整的 `window.__AISPG_MONITOR_BRIDGE__`、`__DSH_QUOTA_CLIENT__` 等 hooks；不要把它们放进启动或加载到线上作为真正插件。清理/替换为一种经确认的客户端 bundle 方案，至少不要遗留两条相互竞争的渠道。
5. Host 持久化还未验证：设置必须用 `configEditor.edit` (或明确支持的 handler) 写入；`raw` 尚未可靠接入最新保存路径；保存设置后确保新规则、定时器速率、订阅退订一致；认证故障与额度为空区分，不能用错误当 0。
6. `lib/connection.js` 与 `quota-input.js` 的清洗条件还没对**实际新响应所有字段**做枚举回归。历史里的 tier 峰值目前 helper 的 `history` 只存 `dailyModelCounts`，若要按站点的原历史单日峰值还原需保留历史用量，注意这不要混淆到当日 `modelCounts`。sessionDead=false + error、模型冷却、同 tier 峰值、不同 Tier 都要新增测试。
7. `package.json` 声明了 icon.svg / README，尚未补全；管理器清单、插件详情、`engines.dsh` 兼容声明、文件列表和 packaged resources 未作验收。`private:true` 对本地链接包可接受但需按管理器要求复核。
8. 未进行真实安装后的 UI 截图、浏览器 console、原生 slot 注册树、重启兼容、HMR reload/卸载收尾、设置保存及 15 秒轮询的实测。没有成功通过 `plugin_manager` 注册新 bundle；没有完成用户最初的「注册到 DSH 插件列表，确保显示并自动刷新」。

## 5. 恢复时的最短路线（从安全、可验证的闭环开始）

1. 读上面站点实测结构，先锁定一种额度口径；不要保留多种方案的猜测式并入。
2. 用**DSH 安装版本真正的 Host Remote 注册/自动发现规范**接上 Client 无凭据 RPC；可以先看 `dsh-typert-loader` 的 `TYPERT` 导出约定、严格 codec、`dsh-host-websocket`/Gateway 远程调用以及 `dsh-api-session-controller/lib/typert.host.js` 的真实 manifest 案例，再用本机版本验证。不要试着伪造 root token、放宽认证、改共享 profile patch 去挂自定义 HTTP 路由。
3. 用假站点在独立测试中验证 Host 读、清洗、归一化、回退、空结果、凭证失效、限流与缓存、设置校验/保存、并发不重入。再按需核对真实站点的匿名 API Key 路径是否成立；如不正确，只用已授权且实际可用的取数渠道，并明确登录前提。
4. 原生 Native Client 进入 `slots`、`sidebarRightTabs`、`sidebar.right.pane.tab`；实现按页签显隐真正的自动 schedule、手动刷新、保存设置后的下一次轮询、异常退避、重置日刷新和卸载。验证没有重复 interval，不在隐藏时刷出请求。
5. 按 DSH 的本地 bundle 工具完成清单和图标，先在隔离 profile 或隔离 Host 验收。只有 **application=applied**，并实际读到运行中 HTTP/Remote 结果、真实 UI 面板与原生插件列表里启用条目，才可报告完成。原安装/原 profile 未经授权不擅改，但用户原先要求注册；恢复时以最新用户指令为准并备份原插件。

## 6. 恢复前检查与环境注意

- PowerShell 启动 DSH 的 Node 为 `C:\Users\2403\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe`，可用 `C:\Program Files\nodejs\node.exe` 做语法/单元测试。当前可用的 `run_code` 只裸调工具，shell 命令用 `tools.pwsh`。
- 源码中英文变量和历史草稿较长；用 `tools.apply_patch` / 小型编辑，不要重写长含引号的 PowerShell 脚本造成意外转义。测试统一用标准 `node --test` 或等价命令，**不要**再用上一轮已经失败的自查表达式充当成功证据。
- 不要改在运行的 App/asar 内文件，不要将未经测试的原生插槽挂到当前 GUI。使用插件管理器的安装/重载/禁用能力（仅执行用户恢复的任务），保留回滚。未执行的命令不要写成已完成。
- 本任务已在 2026-12-26 按用户要求「更新交接文档然后暂停」停止。暂停的是开发/注册，不是停止网站或 DSH 本身。没有后台构建或监控任务需等待；诊断页与测试临时资源可按后续会话需要清理，不要未经检查终止不相关进程。
- 本轮没有写正式任务清单或启动后台构建；不要把原型草稿或任务状态误报为已验收。

## 7. 已查看 / 不应公开的敏感内容

日志及源码中在个别观察结果曾暴露站点 API key，交接仅指出需删去这类值，不重抄。所有凭据、完整原始账号响应与 cookie 字段不得写入交付件或交接报告。
源码 `client.js`、旧 `assets/widget.js` 等均为本地可检查草稿。最终只需要停止时保留的交接，不把整草稿目录交付成可安装版本。
