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
