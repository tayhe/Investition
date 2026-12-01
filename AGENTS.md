<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Investition — Agent 开发指南

投资组合记录与复盘分析网站。详见 `PLAN.md` 获取完整项目计划和待办事项。

## 快速上手

```bash
npm install
cp .env.example .env          # 编辑 DATABASE_URL
npx prisma migrate dev --name init  # 首次迁移
npx prisma db seed             # 种子数据（可选）
npm run dev                    # http://localhost:3000
```

## 技术栈

- **Next.js 16** (App Router) + TypeScript + Tailwind CSS v4
- **Prisma 7** + PostgreSQL — 使用 `@prisma/adapter-pg` 驱动适配器
- **NextAuth v5** (beta) — Credentials Provider, JWT session
- **Recharts** — 图表
- **yahoo-finance2** — 价格数据
- **node-cron** — 定时任务
- **csv-parse** — CSV 解析
- **Docker Compose** — 部署

## 关键约束

### Prisma v7 语法

- Generator 用 `prisma-client`（不是旧版 `prisma-client-js`）
- 客户端 import 路径: `@/generated/prisma/client`（不是 `@prisma/client`）
- Decimal 类型: `import { Prisma } from "@/generated/prisma/client"; const { Decimal } = Prisma;`
- 需要 `@prisma/adapter-pg` + `pg` 包，构造函数必须传 adapter:

```ts
import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
const db = new PrismaClient({ adapter });
```

### Next.js 16 注意事项

- 输出模式: `standalone`（见 `next.config.ts`）
- 先读 `node_modules/next/dist/docs/` 再写代码
- middleware 已弃用，改用 Server Component 中 `auth()` 检查
- instrumentation 自动启动（无需 experimental 配置）

### Auth 拆分

Prisma 客户端不兼容 Edge Runtime，因此 auth 分为两个文件：
- `src/lib/auth.ts` — 仅 JWT 验证，不导入 Prisma（用于 middleware/Server Component）
- `src/lib/auth-providers.ts` — 完整配置，含 Credentials Provider + Prisma（用于 API Route）

### IBKR 限流

- `/SendRequest` 限制：每秒 1 次，每分钟 10 次
- 错误 1001：服务器繁忙，需等待
- 错误 1025：IP 级别封锁（多次失败），需等待 24 小时或生成新 Token
- 系统内置 15 分钟冷却期 + FlexCache 缓存自动降级

### IBKR 定时同步

每日 03:00 NY 时间（避开 00:00-02:00 日切维护）及工作日 18:00 NY 时间（盘后补充）自动执行 `syncAccountData(force=true)`，遍历所有配置了 Flex 凭据的账户，绕过冷却期强制拉取。系统内置最多 60 秒轮询等待异步生成结果。失败时记录日志但不影响其他账户。手动按钮触发时受 15 分钟冷却期保护。

### NY 时区（重要）

服务器在 UTC+8（中国时间），美股交易日为 `America/New_York` 时区。所有写入数据库的日期（Price/ExchangeRate/Snapshot/DailyPosition）**必须**使用 `getToday()`（`src/lib/utils.ts`）获取"今天"。历史价格日期提取用 `getUTCFullYear()/getUTCMonth()/getUTCDate()`。

```ts
// 正确：NY 时区
import { getToday } from "@/lib/utils";
const today = getToday();

// 错误：服务器本地时间（UTC+8 会和美股错位一天）
const today = new Date();
today.setHours(0, 0, 0, 0);
```

### IBKR Flex XML 解析（重要教训）

Flex Query 若配置了「年初至今 + 按日细分」，XML 会包含多个 `<FlexStatement>`（每天一个），每个都有完整的持仓和交易数据。**必须只取最后一个 statement**。

```ts
// 正确：只取最后一个 statement
const lastStatementIdx = xml.lastIndexOf("<FlexStatement");
const xmlToParse = lastStatementIdx >= 0 ? xml.slice(lastStatementIdx) : xml;

// 错误：解析全部会导致数据膨胀（24 个持仓 → 2152 个）
```

其他注意事项：
- OpenPosition 是 tax lot 级别，同一 symbol 有多条记录，需按 symbol 聚合
- OpenPosition 包含已过期期权，需按 expiry 日期过滤
- `costBasisPrice` 可能为 0（Flex Query 未配置成本字段时）
- 多 statement 中同一交易会重复（commission 正负不同），需按 `ibOrderID + side + qty + price` 去重
- FlexCache 年份从 XML `fromDate` 提取，不依赖系统时间
- **多币种折算**：必须优先使用 `attrs.positionValueInBase || attrs.positionValue` 提取市值，确保外币资产（如瑞典股 SEK）以基准货币折算金额计入日持仓和快照，禁止混用名义外币市值
- **完整同步流水线**：无论从 API 自动同步、FlexCache 降级重放还是手动 XML 导入，都必须完整执行 5 步流水线（`upsertTrades` → `upsertPositions` → `updatePositionsWithFifo` → `storeDailyPositions` → `storeDailySnapshotsFromXml` → `createDailySnapshot`），禁止遗漏 FIFO 成本重算或历史日持仓入库

### 标的识别与交易所归一化 (listingExchange)

- **交易所字段**：IBKR 成交记录中的 `exchange` 常为路由/暗池（`DRCTEDGE`, `IBKRATS`），而标的主数据与持仓记录使用的是主上市交易所 `listingExchange`（如 `NASDAQ`）。解析与写入一律优先 `t.listingExchange || t.exchange || ""`。
- **标的查询降级**：通过 `symbol_exchange` 查询 Security 不存在时，必须降级使用 `symbol` 查询（`findFirst({ where: { symbol } })`），避免为同一标的创建多条 Security 记录导致 FIFO 买卖队列分裂。

### 期权与做空计算

美股期权 1 手 = 100 股。核心代数公式（quantity 用真实值，负=空头）：

```
avgCost      = 每股价格（IBKR 原始 / FIFO 计算）
currentPrice = 每股价格（Yahoo 原始）
multiplier   = type === "OPTION" ? 100 : Number(security.multiplier || 1)
costBasis    = quantity × multiplier × avgCost（做空为负值，禁止 Math.abs 翻转）
marketValue  = quantity × multiplier × currentPrice（做空为负值）
pnl          = marketValue - costBasis（统一代数公式，做多做空无需任何分支）
```

注意：Prisma Decimal 在 Server Component 中 `Number()` 返回 NaN，不能用。改用 `type === "OPTION" ? 100 : 1`。

### FIFO 成本与已实现盈亏

支持双向（做多+做空）与多倍乘数标的：
- **佣金分摊**：单笔交易每股佣金分摊必须为 `commission / (quantity × multiplier)`，避免期权将总佣金夸大 100 倍。
- **BUY**：先平空仓 lots（FIFO，平仓盈亏 `(shortCost - buyPrice) × closeQty × mult`），再创建/合并多仓 lots。
- **SELL**：先平多仓 lots（FIFO，平仓盈亏 `(sellPrice - longCost) × closeQty × mult`），再创建/合并空仓 lots。
- **剩余 lots 加权平均** = `avgCost`（每股）。
- **costBasis** = `quantity × multiplier × avgCost`（保持真实代数符号）。
- **拆股/合股（重要教训）**：Flex XML 没有 CorporateAction，成交记录保持拆股前价格。`detectSplits` 从 `DailyPosition` 检测：相邻两日数量变化为整数倍（或 1/整数）、期间无成交、且价格反向变动，则在拆股日前对所有 lots 做 `quantity × f`、`cost ÷ f`。曾因 SNDK 8:1 拆股漏处理，成本被高估 8 倍，未实现亏损虚增约 $11.6k。拆股当天同时有成交时检测会跳过，需手动处理。新增 FIFO 逻辑必须复用 `applySplits`。
- **已实现盈亏按年**：`calculateRealizedPnl(accountIds, year?)` 全部成交都参与配对，但仅统计该年（UTC）发生的平仓；仪表盘传当前年份。已实现不含股息/利息/费用/预扣税，故「已实现+未实现」与权益法总盈亏会有小额差异，**总盈亏以权益法（当前资产 - 年内总本金）为准**。
- **无成交记录的持仓成本**：赠股成本为 0（正常）；历史买入但库中无成交的（如 QQQM）需手动插入 Trade，id 用 `manual-<SYMBOL>-<YYYYMMDD>`，IBKR 同步按 transactionId upsert，不会覆盖或删除。

### 汇率转换与货币换算

统一从 `@/lib/prices/exchange-rate` 导入 `convertCurrency` 与 `getLatestRatesMap`，禁止在各页面局部私有实现。缺汇率时 `convertCurrency` 返回原金额并在服务端日志输出一次 `[exchange-rate] No rate for X -> Y`，看到该日志必须先补汇率。

### 收益率核算与复盘归因体系

- **本金与总盈亏**：
  - `年内总本金 = 期初资产 + 净入金`
  - `今年总盈亏 = 当前资产 - 年内总本金`
  - `简单收益率 = 今年总盈亏 / 年内总本金`
  - `时间加权收益率 (TWR) = ∏(1 + dailyReturn) - 1`（每日剔除出入金：`dailyPnl = totalValue - prevTotalValue - cashFlow`）
- **最大回撤**：必须基于剔除出入金的 TWR 净值曲线（`peak/twrIndex`），禁止用含入金的总资产（入金会掩盖回撤，出金会造成假回撤）。仪表盘与复盘页均已如此；Snapshot 表 `maxDrawdown` 字段仍为旧算法，页面不读取。
- **TWR 与简单收益率差异是正常的**：资金持续入金时两者会明显分开（TWR 不受资金规模影响，简单收益率按全部本金）。
- **出入金对齐与多账户合并**（`portfolio/calc.ts`）：`alignFlowsToDates` 将出入金归到当日或之后首个快照日，首日及之前（已含在期初）、末日之后的丢弃，使净入金与 TWR 扣除一致；`combineDailyTotals` 多账户某日缺快照时沿用其上一次值，避免假跳变。新页面合并快照/出入金必须用这两个函数。
- **Snapshot.cumulativeReturn**：为每日（已剔除出入金）收益率连乘，口径同 TWR。
- **复盘分析「标的盈亏排行」**：
  - 分类切换：支持 `全部 / 盈利榜 / 亏损榜` Tab，移除硬编码 `slice(0, 15)` 截断。
  - 核心指标明确区分：
    1. 标的当日涨跌幅 `%` = `(currentPrice - prevPrice) / prevPrice * 100`（无昨日价时视为当日新开仓）
    2. 标的当日盈亏额 `$` = `dailyPnl`
    3. 组合贡献度 `拉动 ±X.XX%` = `dailyPnl / prevPortfolioTotalValue * 100`（各标的拉动率求和严格等于当日组合投资收益率）
- **非交易日防护**：周末及美股休市日不写入空快照，避免打断连续净值曲线。

### 标的历史交易抽屉与 Trades API

- **接口**：`GET /api/trades?symbol=&year=`，严格按 session 用户所属账户隔离，年份默认使用 `getToday().getUTCFullYear()`，按 `executedAt: "desc"` 排序。
- **抽屉组件**：`TradeHistoryDrawer`，突出显示买入/卖出均价，次行显示数量，根据标的类型（`securityType`）自动匹配单位（股票/ETF 为「股」，期权/期货为「手」，基金为「份」，债券为「张」）。
- **成交均价计算**：买入/卖出均价必须按加权单价计算：`sum(price * quantity) / sum(quantity)`，严禁使用 `sum(amount) / sum(quantity)`（期权等乘数标的会因 amount 包含 100 倍乘数导致均价被放大 100 倍）。

### Yahoo Finance 符号映射

- 外汇对：`USD.CNH` → `USDCNH=X`
- 瑞典股票：`SIVE` (SFB) → `SIVE.ST`
- 期权：`GOOGL 261016P00325000` → `GOOGL261016P00325000`（去空格）
- 其他交易所后缀：`.L` (伦敦)、`.DE` (法兰克福)、`.T` (东京) 等

### 项目结构

```
src/
├── app/
│   ├── (app)/                    # 认证保护的页面（有侧边栏）
│   │   ├── _components/          # 仪表盘专属组件（EquityCurve）
│   │   ├── layout.tsx            # 侧边栏 + SessionProvider + auth 检查
│   │   ├── page.tsx              # 仪表盘
│   │   ├── portfolio/            # 持仓管理（_components/ 含 PositionsTable, TradeHistoryDrawer）
│   │   ├── transactions/         # 交易记录
│   │   ├── analytics/            # 复盘分析（_components/ 含 AnalyticsCharts）
│   │   ├── accounts/             # 账户管理（_components/ 含 AccountManager 等）
│   │   └── settings/             # 设置（_components/ 含 PriceFetcher, CronStatus）
│   ├── login/                    # 登录（独立布局，无侧边栏）
│   ├── auth-provider.tsx         # SessionProvider 封装
│   ├── layout.tsx                # 根布局（最小化）
│   └── api/                      # REST API
├── components/                   # 全局共享 UI 组件（Sidebar, StatCard, ThemeToggle）
├── lib/
│   ├── db.ts                     # Prisma 客户端单例
│   ├── auth.ts                   # NextAuth（Edge-safe）
│   ├── auth-providers.ts         # NextAuth（完整）
│   ├── scheduler.ts              # 定时任务调度器
│   ├── utils.ts                  # 工具函数（含 getToday()）
│   ├── portfolio/                # 组合级通用计算与快照（calc.ts, snapshot.ts）
│   ├── prices/                   # 价格和汇率
│   ├── csv/                      # CSV 解析
│   └── ibkr/                     # IBKR 集成（协议、XML 解析、FIFO 同步）
├── generated/prisma/             # Prisma 自动生成（不要修改）
└── instrumentation.ts            # 启动调度器
prisma/
├── schema.prisma                 # 数据库模型（11 张表）
├── seed.ts                       # 种子数据脚本
└── migrations/                   # 数据库迁移
```

## 开发工作流

1. **改代码前** — 先读相关文件，理解现有模式
2. **改 Prisma schema 后** — `npx prisma migrate dev --name <描述>` + `npx prisma generate`
3. **提交前** — `npm run build` 确保无类型错误 + `npm run lint`
4. **API 路由** — 统一返回 `{ data }` 或 `{ error }` 格式
5. **页面数据** — Server Component 直接调用 `db` 查询，用 `auth()` 获取当前用户

## 当前状态

- ✅ 数据库迁移完成，所有页面接入真实数据
- ✅ 登录/登出 + 路由保护
- ✅ IBKR Flex 同步（API + XML 导入 + 缓存降级 + 每日定时同步 + 完整5步流水线）
- ✅ 标的交易所归一化（listingExchange 优先 + symbol 兜底防分裂）
- ✅ 收益率体系重构（年内总本金/简单收益率/TWR 规范核算）
- ✅ 复盘分析标的排行（涨跌幅、盈亏额、组合贡献度拉动率三重视角，分类 Tab，无截断）
- ✅ Yahoo Finance 价格获取（含符号映射）
- ✅ 定时任务（价格/汇率/快照/IBKR 同步）
- ✅ CSV 导入（Schwab/IBKR/通用）
- ✅ 暗色模式 + 账户管理
- ✅ NY 时区统一（getToday()）
- ✅ 持仓标的历史成交抽屉（点击查看年度买卖记录、加权均价/股数统计、标的类型单位自适应）
- ❌ 无注册页面
- ❌ 无 Schwab API 集成

**详细待办**: 见 `PLAN.md` 第五章。

## 部署

```bash
docker compose up -d --build
docker compose exec app npx prisma migrate deploy
docker compose exec app npx prisma db seed  # 可选
```

### 开机自启

依赖 docker-compose.yml 里的 `restart: unless-stopped`。服务器重启时 Docker daemon 会自动拉起之前在跑的容器。**不需要 systemd unit**——之前实验过 systemd 方案，但属于过度设计（覆盖的场景几乎不会发生，且每次重启都跑额外的 reconcile）。如果未来需要"无论容器之前什么状态，开机都建起来"的强保证，备用方案在 `~/Documents/server-config/docker/README.md` 末尾。

## 禁止事项

- 不要修改 `src/generated/prisma/`（Prisma 自动生成）
- 不要将 `.env` 提交到 Git
- 不要在没有运行 build 验证的情况下提交代码
- 不要引入项目未使用的依赖
