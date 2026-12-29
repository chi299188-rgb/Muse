# HX喜欢游戏平台服务器 (hx-server)

平台真后端原型:注册用户跨设备排行(等级/游玩时长/成就/胜场积分)、平台成就、云存档、联机专区房间。
单依赖 `ws`,其余全 Node 内置。密码 scrypt 哈希存储,令牌 HMAC 签名(7天),接口校验+限流(登录20次/分/IP,全站300次/分/IP),单次数据上报设上限防刷榜。
存储先用本地 JSON 文件(原子写 `data/db.json`);上量后换 SQLite/Postgres,接口不用改。

## 本地启动

```bash
cd ~/workspace/hx-server
npm install --ignore-scripts
HX_SECRET=换成一长串随机字符 npm start        # 默认 http://127.0.0.1:8787
node test/smoke.js                              # 另开终端跑全链路实测(25项)
```

环境变量:`PORT`(8787)、`HOST`(默认127.0.0.1,部署设0.0.0.0)、`HX_SECRET`(正式必须设,否则重启令牌失效)、`HX_DATA_FILE`、`HX_CORS_ORIGIN`(正式收紧到平台域名)。

## 接口

| 方法 | 路径 | 说明 | 鉴权 |
|---|---|---|---|
| GET | `/health` | 健康检查 | 无 |
| POST | `/api/auth/register` | 注册 `{username,password,nickname?}` 密码≥8位 | 无 |
| POST | `/api/auth/login` | 登录,返回 `{token,user}` | 无 |
| GET | `/api/me` | 我的资料(等级/时长/胜场/积分/成就数) | Bearer |
| POST | `/api/stats/report` | 上报 `{playSecondsDelta,scoreDelta,winsDelta,xpDelta}` | Bearer |
| GET | `/api/achievements` | 平台成就目录+我的解锁时间 | Bearer |
| POST | `/api/achievements/unlock` | 解锁 `{id}`(多数成就按数据自动解锁) | Bearer |
| GET | `/api/leaderboard?by=playSeconds\|level\|achievements\|wins\|score&limit=50` | 注册用户排行榜 | 无 |
| GET/PUT | `/api/saves/:gameId` | 云存档读/写 `{data:...}` | Bearer |
| GET | `/api/rooms` | 联机房间列表 | 无 |
| WS | `/ws?token=...` | 联机:发 `{type:create_room,gameId,maxPlayers}` 得6位房间号;`{type:join_room,code}` 加入;`{type:ready,ready}`/`{type:state,state}` 同步;收 `room_joined/player_joined/room_update/player_left` | token |

等级公式:`level = floor(sqrt(xp/100))+1`,游玩每分钟自动+1xp。
平台成就:初到HX/小试身手(10分钟)/沉浸玩家(1小时)/首胜/常胜将军(10胜)/千分达人/崭露头角(5级)/双人同行(进联机房)/云端守护(云存档)。

前端接入:平台登录后存 token;进游戏计时,退出/结算时调 `/api/stats/report`;存档改走 `/api/saves/:gameId`(本地存档保留作离线兜底);排行页调 `/api/leaderboard`;联机专区连 `/ws`。
注意:微信内网页是 HTTPS 页面,接口和 WS 必须也是 HTTPS/WSS,否则浏览器拦混合内容——部署必须配域名+证书(反代自动签)。

## 部署: Railway 海外免费试水(用户已拍板)

一步步操作、环境变量、挂卷和风险说明见 [DEPLOY-RAILWAY.md](DEPLOY-RAILWAY.md)。
`railway.json` 已配好 Docker 构建/启动命令/健康检查;数据卷挂 `/app/data` 才不丢数据。

## 其他部署方式(以后迁国内用)

通用步骤:服务器装 Node≥20 → 传本目录 → `npm install --ignore-scripts --omit=dev` → 设 `HX_SECRET/HOST=0.0.0.0/PORT` 用 pm2 或 systemd 常驻 → Nginx/Caddy 反代到 8787 并签 HTTPS → 平台前端把接口地址指向 `https://你的域名`。
也可用仓库内 `Dockerfile` 构建镜像跑,数据目录挂卷持久化。注意 `Dockerfile` 里不写 `VOLUME`(Railway 不支持该指令会构建失败);Railway 在 Settings → Volumes 挂 `/app/data`,本地 Docker 用 `-v hx-data:/app/data`。
备份:`data/db.json` 定时拷贝即可(上量后换数据库再做正规备份)。

## 已知边界(不糊弄)

- JSON 文件存储适合原型/小规模;并发写多、人多后换 SQLite/Postgres。
- 数据上报靠客户端,已设单次上限但防不住改包刷榜;正式竞技排行要服务端对局校验。
- 无找回密码/邮箱验证;注册先用用户名+密码。
- 联机房间是状态同步示例(位置/血量/准备),具体游戏规则同步按游戏再加;Colyseus 已装在 game-libs,复杂联机可迁移,房间号/鉴权思路不变。
