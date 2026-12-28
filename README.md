# 有空 · Youkong

> 把各自的有空，拼成共同的时间。

一个给同学们用的寒假共享时间拼图：**不用登录、不用密码、不用邀请码，也不强制填名字**。直接点日期或拖动就能匿名参与，再为日期标上「确定有空 / 大概率有空 / 不太确定」。所有人的选择汇总成一张连续山脊图，一眼看出哪一天最容易约到人。

![有空桌面端首屏](preview/desktop-full.png)

## 线上地址

**当前 Worker 地址：<https://youkong-time-collect.player1789.workers.dev>**

- 页面、API 和数据库都在 Cloudflare 上，不需要这台电脑开机，也不依赖聊天会话。
- **注意：`workers.dev` 域名在中国大陆可能被 DNS 污染，国内同学直接打开可能失败。正式分享前需要给 Worker 绑定一个自有域名。**
- 绑定自定义域名的步骤：在 Cloudflare 控制台给账号添加一个域名，按提示把域名的 NS 交给 Cloudflare；等域名激活后，到 **Workers & Pages → youkong-time-collect → Settings → Domains & Routes → Add → Custom domain** 添加例如 `time.example.com` 即可。Worker 代码无需修改；页面和 API 同源，自动识别为托管模式并采用轮询同步。

页面和 API 都在同一个 Worker：`/` 返回静态页面，`/api/*` 由 Worker 处理，数据持久化在 D1。页面资源全部使用相对路径，可直接部署在根路径或子路径。

## 它能做什么

- **无账号参与，也不强制留名**：直接点日期或拖动就能匿名参与，系统自动分配「匿名同学 XXXX」；想留名字可以选填，或之后点头像随时补上。编辑凭证只记在这台设备的浏览器里，下次打开直接继续。
- **拖动圈选、跨月连续**：在日历上按住拖动一次选一整段，支持跨周、跨月；拖动路径弯了也只保留起点到终点的干净区间，不会误选路过的格子。
- **单击切换**：单击某天即选中；再次单击已选日期取消选择，第三次单击重新选中；键盘 Enter 同样支持。
- **三种把握程度**：确定有空（珊瑚橙）、大概率有空（暖金）、不太确定（霁青）。除了颜色，还用实心圆、菱形、虚线边框三种形状态区分。
- **连续山脊图**：59 天真实数据平滑连接的三层连续面积图；最高点一定落在真实日期上。
- **纵轴自动适应**：根据当前最高人数自动取整并调整刻度，46 人满员时自动长到 0–50。
- **自动同步**：托管在 Cloudflare 时每约 8 秒轮询，只对正在看的页面生效；本地 Node 服务仍使用 SSE 实时推送并轮询兜底。
- **不丢选择**：每次改动自动保存；网络不好时保留本地草稿并显示「保存失败 · 点此重试」，恢复联网后自动续存；支持撤销、整段清除。
- **看得清哪一天**：悬浮或点按曲线可查看当天总人数与三种把握的人数构成；右侧「最值得约的三天」可以一键固定。键盘 `←` `→` 逐日查看，`Enter` 固定，`Esc` 取消。
- **上限 46 人**：服务端事务内检查名额，并限制姓名唯一；满员后仍可查看图表，但不能再加入。
- **完整响应式**：1440 / 1280 / 1024 / 768 / 390 / 320 宽度均无横向溢出；手机端支持真实触摸拖动。
- **手机端也能直接上滑**：把握选项固定在手机日历正上方（无需越过整张日历去找），不填名字即可触摸圈选，再次轻点同一天即可取消；320px 窄屏自动减少曲线横轴日期标签，避免挤在一起。
- **触摸设备与减少动态效果**：桌面端鼠标星环和彗尾在触屏上自动关闭；开启「减少动态效果」时也会停用。
- **光感交互**：首屏光球带环绕轨道、卫星、呼吸光晕与扩散光环；桌面鼠标移动有紧跟指针的短彗尾，点击任何位置（包括按钮和日期）都有星环涟漪。

<table>
  <tr>
    <td><img src="preview/desktop-calendar.png" alt="拖动圈选日历" /></td>
    <td><img src="preview/mobile-home.png" alt="手机端首屏" width="260" /></td>
  </tr>
</table>

## 技术结构

- `public/`：纯静态前端（`index.html`、`app.js`、`styles.css`、`ambient.js`、`config.js`、字体）。`config.js` 在本地 Node 与远程 Cloudflare 上自动选择同步方式。
- `worker/index.js`：Cloudflare Worker 后端，同时通过 `env.ASSETS` 提供静态页面。接口：`GET /api/state`、`GET /api/health`、`POST /api/join`、`PUT /api/me/availability`、`PATCH /api/me`、`DELETE /api/me`。
- `worker/schema.sql`：D1 表结构（`members` / `availability` / `meta`）。
- `server.js`：本地和 Docker 可用的 Node HTTP 服务，使用 `node:sqlite`；接口语义与 Worker 一致，另支持 SSE `/api/events`。
- `wrangler.jsonc`：Worker 名称、静态资源目录、`/api/*` 优先路由和 D1 绑定。
- `tests/`：服务端、UI、端到端、公网冒烟测试；`.github/workflows/prod-smoke.yml` 会在 GitHub Actions 里对已部署的 Worker 跑跨浏览器和手机验收（只增删测试自己的临时用户）。

### Cloudflare 部署

前置：Node.js ≥ 24、一个 Cloudflare 免费账号、Wrangler（已在 devDependencies 中）。

```powershell
npm ci
npx wrangler login
npx wrangler d1 create youkong-time-collect-db
# 把返回的 database_id 填进 wrangler.jsonc
npx wrangler d1 execute youkong-time-collect-db --remote --file=worker/schema.sql
npx wrangler deploy
```

部署输出会给出 `https://youkong-time-collect.<子域>.workers.dev`。要给国内同学直接访问，请按上一节绑定一个自有域名。

> 免费额度提示：Workers 免费计划每天 10 万次请求。托管模式每次轮询约 8 秒，只在标签页可见时请求；46 个活跃标签页每小时约 2 万次请求。活动期间够用，长期挂很多标签页则可能碰到免费额度上限。

### 本地运行（Node + SQLite）

环境要求：**Node.js ≥ 22.13**（推荐 Node 24）。运行时没有第三方依赖。

```powershell
npm start
```

打开 <http://localhost:4173>。本机直连使用 SSE 实时同步；数据默认写在 `data/youkong.sqlite`，可用环境变量 `DATABASE_PATH` 修改，**不要误提交或删除真实数据**。

### 本地验证 Worker

```powershell
npx wrangler d1 execute youkong-time-collect-db --local --file=worker/schema.sql --persist-to .wrangler-test-state-assets
npx wrangler dev --local --port 8787 --persist-to .wrangler-test-state-assets --ip 127.0.0.1
```

然后另开一个终端：

```powershell
$env:PUBLIC_URL='http://127.0.0.1:8787'
npm run test:public
npm run test:public:anon
npm run test:public:mobile
```

Windows 上如果 wrangler 报 `miniflare-email-store ... CreateDirectory 拒绝访问`，先创建项目内的 `.tmp` 目录并把 `$env:TEMP`、`$env:TMP` 指向它。

### 其他测试命令

```powershell
npm run test:all      # 服务端 7 项 + Extra UI + E2E（本地 Node + SQLite）
npm run test:public   # 两个浏览器同步 + 清理
npm run test:public:anon
npm run test:public:mobile
```

公网测试只增删自己创建的临时用户，不删除真实同学的数据。若测试中断留下 `验收甲…` / `验收乙…` 的测试用户，应先核对名称再清理。

### 数据

生产数据在 Cloudflare D1（绑定 `DB`，数据库 `youkong-time-collect-db`）。本机 `data/public.sqlite` 是从旧临时公网实例迁移前的来源备份；迁移前的完整 SQLite 快照保存在本机 `data/backups/`，不进入仓库。

可用 Wrangler 查看或导出：

```powershell
npx wrangler d1 execute youkong-time-collect-db --remote --command "SELECT name FROM members ORDER BY created_at;"
npx wrangler d1 export youkong-time-collect-db --remote --output backup.sql
```

### 目录

```
time-collect/
├─ public/                 静态页面与资源（相对路径）
├─ worker/index.js         Worker API
├─ worker/schema.sql       D1 表结构
├─ wrangler.jsonc          Workers + D1 + Static Assets 配置
├─ server.js               Node 本地/Docker 服务
├─ tests/                  测试
├─ .github/workflows/      生产环境冒烟验收
├─ preview/                README 预览图
└─ Dockerfile / compose.yaml
```

## 已知限制

- `workers.dev` 域名在中国大陆可能无法直连；正式分发请绑自定义域名或使用另一条稳定的 HTTPS 入口。
- 托管模式是 8 秒轮询，不是即时 WebSocket；本地 Node 模式仍是 SSE 实时推送。
- 页面数据公开可见：这是匿名参与的共享日历，请不要填手机号、住址等隐私信息。
