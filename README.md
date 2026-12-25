# dsh-aispg-quota-widget

AISPG 每日参考额度监控插件（DSH Web 客户端 + Host 服务）。

> 插件内置的额度数字是**按可调度账号估算的参考值**，不是 Google 官方实时余额，也不代表上游真实配额。页面会以“约剩 / 预估”口径展示。

## 功能

- **每日参考额度**：读取 AISPG 网关的 `/api/status`，按当日 `modelCounts` 与参考日上限汇总每个模型的估算余量、容量与当日已用。
- **右栏明细**：在 DSH 右侧栏注册“AISPG 额度”页签，并在侧栏底部提供入口按钮；展示模型汇总与分账号状态（就绪 / 冷却 / 会话失效 / 异常）。
- **换日倒计时**：按站点返回的 `quotaClock.nextResetAt`（缺省时按 `America/Los_Angeles` 太平洋时间 00:00 自动计算，自动处理 PST/PDT）显示距换日的时间，换日后自动刷新。
- **可见性感知轮询**：仅在页签可见且窗口处于前台时按配置间隔刷新；隐藏或切走后暂停，重新可见时立即补刷；出错时指数退避（最长 120 秒）。
- **配置持久化**：在面板中修改刷新间隔与各模型日上限，通过 Host 的配置编辑器写入 profile，无需手改配置文件。
- **模型口径**：默认参考模型为 `gemini-4-neon: 50`、`gemini-4-hydrogen: 100`、`gemini-helium: 100`、`gemini-3.8-flash: 100`（每号每日，Pro / TIER1 口径）；已停用的 `argon` 系列自动忽略。

## 配置项

`cordis.patch.yml` 中 `aispg-quota-widget` 条目的 `config`：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `baseURL` | `https://chen.fengyunshaohua.us.ci:8443` | AISPG 网关地址，仅接受 HTTPS（本机回环允许 HTTP）；不能包含账号密码 |
| `apiKeyEnv` | `AISTUDIO_API_KEY` | Host 侧读取凭据所用的环境变量名；凭据只在 Host 使用，绝不传给浏览器 |
| `pollMs` | `15000` | 轮询间隔（毫秒），可配置范围 5000–300000，即 5–300 秒 |
| `quotas` | 见上 | 模型 → 每号每日参考上限（整数，0–100,000,000）；面板中可增删模型并覆盖默认值 |

## 估算口径与限制

1. **参考值而非真实余额**：Google 未提供实时剩余额度，插件所有数字均为站点口径的估算（`quotaSource: provider-estimate`）。
2. **只计可调度账号**：仅 `status === ready`、未 `sessionDead`、当日桶（`dailyBucket` 等于站点统计日）、且该模型当日无未到期冷却的账号计入容量；`error`、冷却中、旧日桶账号不计入。
3. **单号余量**：`max(0, 日上限 - 当日该模型已用)`；模型余量为各可调度账号之和。没有明确上限或处于冷却的账号不按满额计，也不把未知余量记为 0，而是标注为未知（百分比显示为 `—`）。
4. **日上限来源**：用户自设值优先；其次 Pro（TIER1）参考值；再次同档账号当日/历史单日峰值。不同档位（TIER0/TIER1）分开估算，不会把 Pro 额度套到所有账号上。
5. **日桶隔离**：`dailyBucket` 与站点统计日不一致的历史账号用量不扣减今日额度，也不计入今日请求数。
6. **历史峰值仅作参考**：历史 `dailyModelCounts` 的峰值可参考，但不能等价于今日实际调度余量。
7. **认证**：Host 侧使用 `AISTUDIO_API_KEY` 凭据（环境变量 / DSH 凭据存储）访问网关；凭据不进入浏览器、不写入客户端、不随响应回传。清洗器只保留展示所需字段，丢弃 `cookieNames`、`apiKey`、限流元数据等无关字段。
8. **前提**：站点需可被 Host 网络访问且返回新版 `/api/status` 结构；若站点接口变更或认证失效，面板显示错误信息而不是把错误当作 0。
9. **未验证项**：Host 远程调用与持久化依赖当前 DSH 版本的插件/配置接口；若当前版本不支持保存，面板会提示使用 DSH 配置编辑器。

## 兼容性

- `engines.dsh`: `^0.3.0-rc.1`（覆盖 0.3.0-rc.1 至 0.3.0-rc.x）。
- 客户端通过 DSH 的 `window.__ModuleLoader__` 注册，声明 `dsh.client.platform: web` 与 `immediately: true`，注入 `dsh-client-ui-slots`、`dsh-client-ui-sidebar`、`dsh-client-ui-sidebar-right`。

## 测试

```bash
cd aispg-quota-plugin
npm test        # 等价于 node --test test/*.test.mjs
```

测试使用本地假网关（`127.0.0.1` 临时端口）与合成 fixture，不包含任何真实 API Key、Cookie 或邮箱样本。
