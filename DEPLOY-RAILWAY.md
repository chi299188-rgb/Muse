# HX 服务器部署: Railway 海外免费试水

选 Railway 的原因(2026-12-29 核官方文档): 免费计划每月 $5 用量额度、不用绑卡、
能挂 1 个 0.5GB 持久卷(Volume)。对比 Render 免费档: 不能挂持久盘,
休眠/重启/重新部署就丢本地文件——我们的账号排行存 JSON 文件, Render 会丢数据,不选。

## 已准备好的(不用改)

- `Dockerfile`: Node 22,启动 `node src/server.js`,监听 `0.0.0.0`,端口读 Railway 注入的 `PORT`
- `railway.json`: Docker 构建、启动命令、健康检查 `/health`(120 秒)、失败自动重启(最多5次)
- 数据文件路径 `/app/data/db.json`(环境变量 `HX_DATA_FILE` 已在 Dockerfile 写好)
- 收到休眠/重启信号(SIGTERM)会立刻落盘再退出

## 需要用户本人做的(账号这步助手不能代办)

前置: 代码先推到 GitHub 仓库(公开还是私有由用户拍板,推荐私有;推送前助手会先确认)。
已连接的 GitHub 账号是 `chi299188-rgb`。

1. 打开 https://railway.com/login ,点 **Login with GitHub**,用自己的 GitHub 账号登录并授权
   (授权时只勾 hx-server 这一个仓库即可;不用绑卡,出现绑卡页面直接关掉,那是付费计划)。
2. 点 **New Project → Deploy from GitHub repo**,选 hx-server 仓库。Railway 会自动读
   Dockerfile + railway.json 开始构建。
3. 进服务的 **Variables** 页,点 **Raw Editor**,粘贴下面四行后保存:
   ```
   HOST=0.0.0.0
   HX_TRUST_PROXY=1
   HX_DATA_FILE=/app/data/db.json
   HX_CORS_ORIGIN=https://happy-sun-7taf.litepage.site
   ```
   再单独加一条 `HX_SECRET`: 值自己编一长串随机字符(32位以上)直接填进去,
   **不要发到聊天里**。它用来签登录令牌,以后别改,改了所有人要重新登录。
   `PORT` 不要填,Railway 自动注入。
4. 进 **Settings → Volumes → Add Volume**,Mount Path 填 `/app/data`(这一步最关键,
   不挂卷,每次重新部署账号排行全没)。免费计划卷上限 0.5GB,存 JSON 够用很久。
5. 进 **Settings → Networking → Generate Domain**,得到
   `https://xxxx.up.railway.app` 这样的地址。打开 `地址/health`,
   看到 `{"ok":true,...}` 就是活了。把这个地址发回主聊,助手负责接平台前端。

## 免费档的真实风险(如实说)

- **会休眠**: 免费服务闲置约 5-10 分钟没流量就睡,下一个人打开要等它醒,
  第一次请求可能慢几秒甚至先报错一次,刷新就好。联机房间在休眠时断开,房间没了要重建。
- **额度**: 每月 $5 用量,睡着不怎么耗;人多了/一直有人玩,额度用完当月停机,下月恢复。
  新账号另有 30 天试用期(一次性 $5、限制更宽),试用结束转免费计划,服务和卷保留。
- **数据**: 挂了卷后,重新部署/重启/休眠都不丢 `db.json`。但卷只有一份、没有自动备份;
  账号被封/额度长期欠费,官方说卷会在额度过期约 30 天后删除。重要数据以后迁国内服务器时导出。
- **大陆访问**: 海外节点,微信里打开稳定性未实测,可能慢。先试水,正式运营再迁国内轻量云
  (代码和数据文件原样搬,不用重写)。
- **防刷**: 时长/积分靠客户端上报,已设单次上限,防不住改包刷榜;试水期够用。

## 部署后平台前端怎么接(助手做,用户不用管)

平台把接口地址设为 Railway 域名:
- 登录/注册 → `POST /api/auth/register|login`,存 token
- 排行页 → `GET /api/leaderboard?by=playSeconds|level|achievements|wins|score`
- 成就墙 → `GET /api/achievements`
- 游玩计时/结算 → `POST /api/stats/report`
- 云存档 → `GET/PUT /api/saves/:gameId`(本地存档保留作离线兜底,联网时以云端为准)
- 联机专区 → `wss://域名/ws?token=...`,房间号加入/状态同步
- 接口失败/休眠唤醒中 → 前端显示"服务器唤醒中"并自动重试一次,不白屏
