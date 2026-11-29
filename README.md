# 企业采购席位的 OIDC 身份接迁与双租户并存

`lab/` 提供本地资料接口，`data/` 保存各来源的合成记录。运行使用 Linux 和 Node.js 22。资料不含真实客户账户或联系方式。服务器只监听回环地址，默认端口为 4190，可通过 `PORT` 修改。设置 `LAB_PORT` 时优先使用它。`GET /health` 检查资料服务是否已就绪。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm start
```

`npm test` 核对资料接口、合成签名以及适用的身份提供方交互。`GET /sources` 查询可用资料源。`GET /sources/{id}/key` 返回该次服务实例的公开 JWK，`GET /sources/{id}/records` 返回全部登记记录，附加记录编号可查询单条。编号的作用范围是资料源。响应是以数组封装的签认数据，`payload` 是含 `issuer` 的原始 JSON 的 Base64URL 编码，`signature` 是对 `payload` 的 ASCII 字节作的 Ed25519 签名。资料服务不接受写入。给出的时刻使用 UTC，时刻字段按各自来源解释。资料服务重启会更新演练密钥。

## 资料来源

- `tenants`。席位名册与各企业可以提出交接的操作员。`subject` 是本地 OIDC 提供方内的主体编号。席位编号在企业内使用，生效期限是左闭右开。`client` 对应身份方公开注册的客户。
- `review`。旧提供方不可用时的企业人工复核记录。`tenant` 和 `seat` 是复核的公司及席位，`old` 和 `new` 各由 provider 与 subject 组成。`verifiedAt` 是复核发生时刻，`expiresAt` 是最晚可使用时间。`retracts` 指只对列出的复核记录撤回。

## OIDC 身份方

`npm run issuer` 在回环地址启用 `legacy` 和 `modern`。默认端口分别为 4191 和 4192，可用 `LEGACY_PORT` 和 `MODERN_PORT` 覆盖。两个来源各有独立的发现端点和 JWKS。已登记的公共客户端是 `buyer-desk`（回调 `http://127.0.0.1:4201/oidc/callback`）和 `buyer-training`（回调 `http://127.0.0.1:4202/oidc/callback`）。授权码交互使用 PKCE S256。请求中的 `acr_values` 指定所需核验类型，`max_age=0` 请求一轮新登录及其 `auth_time`。

身份方的登录停留点为 `/demo/interaction/{uid}`。以当前浏览会话对这个地址发出 GET 可以看到合成人员和该来源的核验类型。POST 到同一地址时，查询参数 `person` 选择模拟身份，`acr` 可选且默认为 `signed-in`。保留身份方设置的 Cookie 并继续它的重定向，即可获得有签名的令牌。两个来源都可能有 `m51`，邮箱也可能相同，分别按各自来源理解。身份方每次启动会生成新密钥。

席位交接使用本地演练时钟，人工复核样本以记录内时刻为准。直接交互路径中的登录凭据采用身份方实际时钟，`auth_time` 由客户端的 `max_age` 请求取得。

## 采购身份入口（`src/`）

采购台在资料服务与身份方之上提供一个只监听回环地址的 Node.js 服务（默认端口 4201）。它本身不保存账号密码，登录后以**签发方 `iss` + 主体 `sub`** 确认外部身份；同邮箱跨提供方（两个来源都可能有 `m51`、`buyer@sandbox.invalid`）不会被合并。会话 Cookie 只承载 `(provider, subject)`，每次访问都按当前席位登记现场计算可用委托，因此切换、交接、撤回对新旧会话立即生效，不随会话缓存放大权限。

启动顺序（三个进程，各自独立密钥）：

```sh
npm start          # 合成资料服务，回环 4190
npm run issuer     # legacy 4191 与 modern 4192 两个身份方
npm run desk       # 采购身份入口，回环 4201；启动时打印 LAB_TOKEN
```

`npm test` 覆盖资料验真、OIDC 交互、领域规则与端到端工单。`node lab/smoke-e2e.mjs` 在三个服务运行时做一次人工冒烟。

### 模块划分

- `src/feeds.mjs` / `src/http-json.mjs`。资料客户端只接受 Ed25519 签名验真后的记录，校验失败即拒绝；内置 `fetch`（undici）把 4190 列为禁用端口，回环 JSON 请求改走 `http` 模块，仅用于本演练环境。
- `src/oidc.mjs`。PKCE S256 授权码流程，独立发现文档与 JWKS；核验 `iss`、`aud/azp`、`state`、`nonce` 与本次登录绑定，并按身份方实际时钟校验 `auth_time` 新鲜度与所需 `acr`。
- `src/domain.mjs`。席位登记、迁移工单、权限冲突、撤回回归、席位模式与访问判定（纯内存，全部规则集中于此）。
- `src/sessions.mjs`。采购台自签的 Ed25519 会话令牌，仅回环使用。
- `src/clock.mjs` / `src/server.mjs` / `src/app.mjs`。演练时钟、HTTP 路由与装配。

### 交接路径与规则

- **双登录（dual）**。管理人发起工单后，新旧主体各自完成一轮带 MFA 的近期实名会话（legacy 要求 `sms-session`，modern 要求 `recent-passkey`），证明绑定到工单；两侧齐备才交接。单方证明保持等待，任一方不是工单当事人即拒绝。
- **企业复核（review）**。旧账号无法登录时，凭资料中仍在有效期且未被撤回的复核回执，且新主体仍需独立完成高保障登录，并独立核实新主体与该席位当前确有可承接的旧委托。撤回记录（`retracts`）按生效时刻使目标回执失效。
- **企业授权边界**。只有该企业登记的管理人能发起与处置本企业工单；旧主体关联多家企业时，一家企业的确认只动本企业席位，别家委托不受影响。
- **权限冲突**。新主体在同企业同席位已持有不同动作的委托时，新承接委托被冻结并标记冲突，由管理人选定哪份继续；选定前两份权限不合并。
- **分席位切换**。席位可单独设为 `legacy`/`modern`，访问判定按席位过滤提供方；只收紧被切换席位，同一主体在别家企业的有效委托仍可用。
- **撤回与回归**。管理人撤回刚交接的委托后，新旧会话都不能再用；旧委托仍在有效期且由旧主体独立确认才重新开放，旧委托已到期则永久关闭。
- **身份方不可用**。无法验证新登录证明时工单保持 `suspended`，暂缓期间不接受证明、不签发可访问席位的会话，绝不把迁移临时授权当作普通登录。

### HTTP 接口

| 方法与路径 | 身份 | 说明 |
| --- | --- | --- |
| `GET /health` | 无 | 联动检查资料服务 |
| `GET /oidc/login?provider&purpose[&caseId&side]` | 无 | 发起普通登录或绑定工单的证明登录，跳转身份方 |
| `GET /oidc/callback` | 无 | 授权码回调，核验令牌；普通登录签发会话，证明登录回写工单 |
| `GET /me` / `GET /me/seats` | 员工 | 仅本人当前席位与本人可继续的办理动作 |
| `POST /me/cases/return` | 员工 | 旧主体独立确认回归 |
| `POST /me/cases/review-complete` | 员工 | 新主体凭复核回执接回席位 |
| `GET /admin/overview` | 管理人 | 等待方、已转交席位、旧主体剩余能力、席位模式 |
| `POST /admin/cases` / `GET /admin/cases[/{id}]` | 管理人 | 发起/查看迁移工单 |
| `POST /admin/conflicts` | 管理人 | 选定冲突席位继续生效的委托 |
| `POST /admin/seat-modes` | 管理人 | 分席位切换提供方 |
| `POST /admin/withdraw` | 管理人 | 撤回刚交接的委托 |
| `POST /lab/clock`、`/lab/clock/advance`、`/lab/reload`、`/lab/suspend-case`、`/lab/providers` | `labToken` | 演练运维：时钟、资料重载、暂缓、身份方地址 |

`labToken` 通过启动时打印的 `LAB_TOKEN` 以查询参数提供，仅用于演练控制接口。主要环境变量：`PORT`、`FEED_ORIGIN`、`LEGACY_ISSUER`/`MODERN_ISSUER`（或 `LEGACY_PORT`/`MODERN_PORT`）、`CLIENT_ID`、`REDIRECT_URI`、`PROOF_MAX_AGE_SECONDS`、`LAB_CLOCK`、`LAB_TOKEN`。空字符串环境变量按未设置处理。
