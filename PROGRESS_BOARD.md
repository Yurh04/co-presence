# co-presence 项目进度看板

> 基于当前仓库结构、源码与提交历史的只读整理；没有明确证据时不猜测模块状态。

## 仓库概况

- 项目：co-presence，版本 `1.0.0`
- 产品形态：浏览器网页端 + Electron macOS 桌面桌宠
- 核心运行时：Node.js >= 20
- 仓库没有 README、ROADMAP、Changelog 或明确的待办文档。

## 功能模块状态

| 模块 | 状态 | 功能与证据 |
|---|---|---|
| 房间与成员管理 | 已完成 | 房间码校验、最多 16 人、成员 TTL 清理：`server.js:9-11`、`server.js:204-206`、`server.js:291-302` |
| 多端在线状态同步 | 已完成 | Web 与桌面端统一房间码和规范化名字生成成员身份：`server.js:91-94` |
| Web 与桌面信号合并 | 已完成 | 合并 key/mouse/idle/visible/manual 信号并保留最近来源：`server.js:96-127`；提交 `9b4c5b2991cbe41da5b74bbe5eb8a1b31a664777`、`ea490e3b32d5f18f43369f605d8e26a06a4d7860` |
| 自动状态识别 | 已完成 | 支持在线、输入、疯狂输出、挂着、离开及手动状态：`server.js:38-53`；Web 心跳见 `index.html:595-603`、`index.html:678-724`，桌面端见 `desktop/main.js:81-115`、`desktop/main.js:256-315` |
| 网页端房间界面 | 已完成 | 房间加入、成员卡片、邀请链接、状态切换、萌宠选择和状态指标：`index.html:381-453`、`index.html:502-519`、`index.html:841-906` |
| 桌面桌宠 | 已完成 | Electron 无边框透明窗口、托盘、置顶、鼠标穿透和拖拽：`desktop/main.js:207-254`、`desktop/main.js:136-205`、`desktop/main.js:329-397` |
| 桌宠皮肤 | 已完成 | 支持团子、柴犬、幽灵，并由服务端权威同步：`server.js:20`、`server.js:226-239`、`desktop/renderer/pet.html:973-979`；最近同步提交 `5f228faeccf08d21b8280175383d3d88541856e3` |
| 跨端皮肤、昵称和状态说明同步 | 已完成 | 桌面心跳携带皮肤、备注及手动状态，服务端合并并回传：`server.js:241-263`、`desktop/renderer/pet.html:1016-1053` |
| 备注状态 | 已完成 | Web/桌面支持最多 24 字备注并持久化：`index.html:880-883`、`desktop/renderer/pet.html:747-750`、`desktop/main.js:46-55` |
| 轻推互动 | 已完成 | `/api/poke` 创建短时通知，网页和桌面端接收动画或气泡：`server.js:266-273`、`index.html:709-716`、`index.html:841-846`、`desktop/renderer/pet.html:1074-1080` |
| 一起专注 | 已完成 | 支持 0–120 分钟专注计时、发起者记录及服务端计时：`server.js:275-283`、`index.html:894-906`、`desktop/renderer/pet.html:1082-1095` |
| 本地日常统计 | 已完成 | 记录每日按键、鼠标活动和专注分钟：`desktop/main.js:34-79`、`desktop/main.js:333-338` |
| 桌面权限降级 | 已完成 | 辅助功能未授权时使用系统空闲时间估算活动：`desktop/main.js:261-276`、`desktop/main.js:368-373` |
| macOS 透明窗口稳定性修复 | 已完成 | 禁用硬件加速并限制透明窗口崩溃重试：`desktop/main.js:13-15`；提交 `c42981dfe4b564ac58c4e318ea07e5bb130c7dc2` |
| 打包与启动脚本 | 已完成 | 根包提供 `node server.js` 启动，桌面包提供 Electron 启动，构建脚本复制运行产物：`package.json:1-13`、`desktop/package.json:1-16`、`build.sh:1-6`、`run.sh:1-4` |

## 明确进行中模块

仓库中没有发现明确标记为进行中的文件、TODO、分支或提交说明，因此本看板不列入猜测性的“进行中”模块。

## 明确待做模块

未在仓库中发现明确待办证据：

- 未发现 TODO、TBD、FIXME 或中文待办标记。
- 未发现 README、ROADMAP 或 issue/changelog 中的待办章节。
- 未发现测试脚本、lint 脚本或测试目录；`package.json` 仅声明 `start`。
- 因此不能将未验证需求猜测为待办模块。

## 提交演进证据

- `c2f2e9a151f67487399cbe7d7a7511954557aa45`：初始版本，新增网页、桌面宠、服务端及构建脚本。
- `9b4c5b2991cbe41da5b74bbe5eb8a1b31a664777`：合并网页与桌面端成员身份。
- `ea490e3b32d5f18f43369f605d8e26a06a4d7860`：桌宠与共享网页状态同步。
- `c42981dfe4b564ac58c4e318ea07e5bb130c7dc2`：修复 macOS 透明窗口 GPU 崩溃。
- `5f228faeccf08d21b8280175383d3d88541856e3`：同步桌宠皮肤、修复合并和备注保留，并补充鼠标桥接。
