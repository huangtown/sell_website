# sell_website

CodingGreat 单商户预付额度商城与提货系统。客户联系管理员预付，店主或财务核实收款后添加店内余额。客户用余额购买商品，按商品配置领取本地库存或凭提货码申请上游采购。普通模式下线上充值关闭。

**当前阶段为上线前验收，数据库版本为 18。** 已知问题及放行条件见 [上线待办](TODO.md)。部署、备份、升级和商家操作见 [服务说明](server/README.md)，历史决策见 [需求记录](PRD.md)。

## 本地验收

在项目根目录使用 Node.js 24。服务端使用内置 SQLite，无需安装第三方依赖。首次运行时，先确认未将 `FOLD_DB` 指向业务库，随后创建验收店主。

```powershell
node server/admin.js bootstrap-owner --sandbox
```

在第一个终端启动网站。

```powershell
$env:FOLD_UPSTREAM_PURCHASE_MODE='mock'
node server/http.js --sandbox --seed
```

在第二个终端启动提货进程。

```powershell
$env:FOLD_UPSTREAM_PURCHASE_MODE='mock'
node server/worker.js --sandbox
```

打开 [本机商城](http://127.0.0.1:4173/) 或 [提货页](http://127.0.0.1:4173/pickup)。上述模式使用演示商品和虚假交易，默认将验收库及店主凭据保存在项目旁的 `product_site-private/online/sandbox/`。切勿将验收服务暴露到公网。

## 运行自动化测试

```powershell
node --test "server/*.test.js"
```

测试使用内存数据库、本机 HTTP 和模拟响应。真实库存、真实浏览器及正式环境需要单独验收。

## GitHub Actions 与 Docker Hub

[Docker Hub 工作流](https://github.com/huangtown/sell_website/actions/workflows/docker.yml) 在 `main` 收到推送时构建镜像，在禁用外部网络的容器中运行测试，随后检查网站、提货进程和共享数据库。

普通提交只执行检查。需要发布时，在 GitHub Actions 中选择 **Docker Hub → Run workflow**，分支选 `main` 并勾选 `publish`。也可在推送到 `main` 的最后一条提交消息中加入 `[publish-docker]`。工作流通过检查后才使用仓库密钥 `DOCKERHUB_USERNAME` 和 `DOCKERHUB_TOKEN`，发布 `<Docker ID>/sell_website:<完整提交号>` 并核验远端镜像。不会覆盖 `latest` 或自动部署服务器。

镜像默认启动网站，提货进程使用同一镜像执行 `node server/worker.js`。两个容器须共享同一可写卷并挂载到 `/data`，默认数据库为 `/data/store.sqlite`。镜像内监听 `0.0.0.0:4173`，建议只映射到宿主机 `127.0.0.1:4173`，通过反向代理提供 HTTPS。直接运行 Node.js 时仍默认只监听本机。

## 目录

| 路径 | 用途 |
| --- | --- |
| [online/](online/) | 在线商城、商家工作台、采购记录与提货页面 |
| [server/](server/) | HTTP 服务、提货进程、账务、采购、迁移脚本和测试 |
| 根目录的 JS 和 CSS | 商品目录、结算、订单、交付等共用界面 |
| [index.html](index.html) 和 `fold-demos*.html` | 早期离线原型和演示快照 |

## 配置与数据

正式环境通过 `server/http.js` 提供在线页面。服务说明中的磁盘路径仅为示例，请按部署环境替换。数据库、店主凭据、密钥、账单及备份应保存在项目目录之外。仓库只保留 [支付宝测试配置模板](server/alipay-sandbox.example.json)。
