# Client UI

标准 `verify`、`check` 的完整验证分支与 CI 的 `verify:ci` 均执行 `test:client:visual`，在一次 Client 测试生成的实际 renderer 夹具上检查关键控件的尺寸、可读性、悬停、键盘焦点、禁用反馈及布局。浏览器准备、覆盖清单、故障反例与官方宿主验收边界见 [Client visual contract](client-visual-contract.md)。

PTC Plus 提供**插件设置卡片**。卡片座位由宿主代际决定：更早、未冻结的代际在 DSH Web/Desktop 的 Settings → Plugin configuration 中以 `settings.plugin.item` 渲染，当前代际在侧栏 Plugins → Installed 页面以 `plugins.row.config`（键 `<包名>#<行 id>`）渲染该 bundle 自己的配置；General 设置不是本卡片的座位，`src/client-host-compat.js` 只发布到这两个插件配置座位，由声明了槽位的那一代决定哪个生效，卡片按座位提供的 `summary`/`page` 视图分别渲染一句描述与完整表单。输入框旁的星光菜单还直接打开复用同一表单的应用内设置窗口，不依赖宿主页面的局部导航状态；菜单项悬浮提示保留原生设置座位的路径。

Client 根入口只依赖 `slots`、`locale`、`connection` 和 `remote`；settings transport 由当前代的 `configForms` 或更早未冻结兼容支的 `settingsScope` 可选注入提供，两者都缺席时不再等待某个名字出现：插件以 `internal/config-spec.js` 的默认值参与订阅，transport 出现时自动接管，因此改名或裁剪设置传输只会降级设置面，不会让根入口在注册任何贡献之前挂起。功能资格只被显式关闭：可读快照按字段判定，不可读快照按同一份默认值判定，`enabled: false` 才关闭。头部贡献直接消费公开 session slot 提供的 `useProjection`；REPL 注册另依赖 `sessions` 的当前选择和 projection face。命令卡片等待公开 command slot，composer 管理入口直接消费现有管理 Remote；其中的编写动作再等待 `remote.commands` 与公开输入 hooks，不依赖已改名的 conversation registry 或未使用的 `ui-session` 模块。缺失、卸载或迟到的 slot/provider 只影响需要它的贡献；没有 `useProjection` 时不挂载依赖它的会话视图，命令卡片保留宿主结果但不提供草稿操作。没有输入 hooks 时不显示编写动作，已有全局绑定仍可查看和启停。preset 优先读取 `agentPreset` projection，缺失时依次读取会话公开摘要里的 projection 值与旧宿主的 `agentPreset` 字段；binding 值和草稿资格不采用该回退。当前会话身份取宿主已发布的选中证据：更早未冻结的选择形状在会话列表上投影 `current`，当前代际把视图选择留在 controller 之外、以主视图持有的会话表达。两者都不读取私有 store。设置和独立正文 tool view 继续可用，不读取私有 store 或自行重建会话状态。

组件通过 renderer 提供的 `useProjection`、旧宿主的公开 `useSessions` 和注入 `hooks` 读取外部状态，设置写入与 RPC 由 apply 层注入 callback。业务组件不自行构造 external-store hook。设置、slot、provider 与插件释放共同拥有注册和订阅的生命周期；开关关闭时撤销相关贡献。

设置 transport 各自拥有 injection registration 和订阅，即使两者返回同一个 preference face 也不共享释放身份。`configForms` 优先，仍存活的 `settingsScope` 保持备用；优先项移除后读写回到备用项，不以默认开启覆盖其显式关闭值。移除备用项不得撤销当前项，插件释放回收所有订阅。

REPL 对 composer 的接管优先使用当前公开 `sessionId`/`pendingInteraction` 参数；旧宿主仅在 `session.sessionId` 匹配且 `interactions` 为空数组时允许接管。审批、提问和无法确认的交互状态继续显示宿主 composer，不通过 DOM 隐藏输入框。

冻结 Host 图只证明当前成员；更早回退的 fixture 证据和误删后果见[安装：兼容证据](installation.md#compatibility-evidence)。这些接口形状差异由 `src/client-host-compat.js` 集中处理：组件使用 `useSessionPreset`，注册层使用 `watchCurrentSessionPreset` 跟随当前会话及其 projection，并用 `isIdleSessionComposer` 判断 composer 资格。适配模块负责证据优先级与订阅切换、释放；`src/client.js` 负责设置开关、PTC 功能资格和 slot 生命周期。当前会话变化时重新读取公共能力，不缓存全局宿主版本或会话能力。

Client 按数据、传输、注册与视图分文件，沿用既有 `createX(React, deps)` 工厂：`src/client-copy.js` 拥有双语字典，`src/client-styles.js` 拥有样式数据、样式表的 DSH 归属（创建时即写 `data-plugin`/`data-plugin-css`，因此不会被后物化的插件认领，也不会随别的插件被删除）以及对依赖方挂载的全局样式表（CodeMirror 的 style-mod）的收编，`src/client-primitives.js` 拥有“宿主 primitive → 可用组件”的唯一解析与缺失兜底，`src/client-rpc.js` 与 `src/client-transport.js` 拥有 Remote 调用和观察传输，`src/client-feature-gates.js` 拥有“设置快照 → 功能资格”的唯一映射与受门控注册，`src/client-catalog.js` 拥有全局目录读取，`src/client-workbench.js` 拥有工作台状态迁移与视图，`src/client-settings-view.js`、`src/client-tool-view.js`、`src/client-repl-view.js`、`src/client-authoring-view.js`、`src/client-indicator-view.js` 各自拥有一个 slot 的视图。`src/client.js` 只做装配与注册，不持有业务状态。设置快照到功能布尔只有一个纯函数（`featureEnabled`），受门控贡献共用一个“订阅 → 判定 → 注册/注销 → 回滚”实现（`registerGated`）；preset、projection 和公共能力仍由各自 owner 判定，在调用点与设置资格组合。

## 缺失组件回退

回退菜单和弹窗的输入法 guard 覆盖 compositionstart 到 compositionend 后的 closing key；该 key 被消费或 keyup/window blur 释放后，独立普通 Escape 才能关闭。每次按下 Escape 只关闭一层，repeat 事件仍被消费但不再次关闭外层弹窗。该边界与原生 primitive 的生命周期一致，保留尚未保存的草稿。

缺失 primitive 包或 `Menu.children` 时，插件自有菜单保留入口的正常布局，列表通过 React DOM 基线 portal 到 `document.body`，只用公开 `getAnchorRect` 与 viewport 为自己的列表定位和限制高度。自有 Modal 的普通与 `headless` 模式共用 portal、mask 和焦点层；`headless` 只移除默认标题与正文装饰，不取消模态遮罩。`npm run test:client:fallback` 在隔离 Chromium fixture 中验证小视口菜单操作、背景 pointer 阻挡与关闭后的焦点返回；它不替代 packed Host 的完整浏览器验证。

## 设置命名空间

当前 Host half 的 `Config` 文档由 DSH 公共 `settings` 服务按 owning Loader entry 的 profile ID 寻址；更早 section installer 兼容支仍注册 `ptc-plus` 命名空间。失败补偿由 settings compatibility owner 绑定同一写入身份，不把固定 namespace 当作 profile entry ID。字段清单、默认值和校验来自 `internal/config-spec.js`，
由 `index.js` 的 `Config` schema 与设置注册共用；client half 构建时把同一份字段清单打进 bundle，不在 UI 中复制默认值。`CONFIG_MODULES` 与 `CONFIG_GROUPS` 独立拥有功能模块和展示顺序：核心工作区（REPL 语法、状态与恢复）、扩展与容错（工具扩展、调用容错）、界面与资源（界面显示、资源限制）、实验性（能力与上下文）。配置页与弹窗将总开关与导航顶部的 PTC Plus 标题合成无描边的一行，整行标题可点击，开关状态代替重复的已启用标签；静态模块标题使用小字与分隔线，导航项使用图标、箭头和选中标记，正文不重复总开关；旧折叠卡片保留置顶的总开关。设置工作台在宽屏下使用左侧分区导航与右侧内容双列布局，小屏回退为横向导航与独立正文；官方插件配置页使用独立留白和以实际容器宽度决定的分栏，正文有界滚动，小容器导航变为横向列表；弹窗导航和正文分别滚动，正文滚轮与分区导航都不移动左侧导航或共享弹窗容器；桌面导航的高度受实际正文视口约束，短窗口中独立滚动以显示键盘焦点；窄且极短的弹窗将标题开关与横向导航合成一行，进一步压缩头部和标题留白，保留正文视口。键盘焦点只在自有横向导航列表内展开，分区定位按实际正文高度保留可用留白。分区导航只设置插件自有正文的滚动位置，不调用会连带移动外层页面的 `scrollIntoView()`；每个字段只展示一次，各组使用独立标题、留白与分隔线；能力与上下文内部的当前会话能力方案显示有效选择与待刷新状态。

能力面通过能力 Remote 的只读 `session-catalog` 操作读取一份与会话相关的供给，两个入口读的是同一条读：调用方指名会话时，工作目录取自该会话的 header，供给来自该会话作用域自己的声明（或该会话记录的冻结面）+ 已保存配置 + 该会话自己的日志；未指名时只读 `hostSupply({})`，那是宿主在进程作用域的声明（不含 preset 在 agent 作用域注册的条目），不是任何会话的陈述，且这样一次读不列出绑定行——绑定采纳没有保存地址。指名会话的分支与 `inspect` 返回的冻结方案分开。分组标题旁的总开关保存 `capabilityContextEnabled`，整体暂停而不改写子项；页面的取值不随之改变，配置库和冻结来源复制保留该维度。`src/client-capabilities-view.js` 拥有能力配置、提示设置、使用统计、提示文本和配置方案五个页签；页签支持方向键与 Home/End，字段仍由原配置 owner 保存。能力页挂的是唯一能力面：搜索、类别与来源筛选在工具条上，表身按供给顺序列出对象、类型、来源与两个保存格（保存·启用／保存·披露），会话入口再列出两个本会话格（本会话·启用／本会话·披露）并加一列回执；设置入口固定新会话默认，那三列在它上面整列不存在，不是空着也不是禁用。保存格只陈述这份记录**为这个对象**写下的那一维：它能写下这一维就照写，没写下就写「自动」；分类规则、成员行上的 server 规则与文档底层会在运行时为它作答，但那是解析，不上屏、不改值，也不撤掉控件（见 [能力面：概念契约](capability-surface.md) §8.1c）。页面因此也没有「未设置」这种写法；本会话格陈述本会话的记录，没有记录时写「继承」。名称下方不使用 provider 原始介绍。只有公共目录证明 MCP 来源时才标记 MCP，不从工具名称猜测服务器。Skill 来源使用公开 provider/source，Skill 调用资格取该次供给的声明。这份清单是宿主对这个会话的声明，不需要本会话有可刷新的运行时：工具来自该会话作用域的工具注册表视图（含 preset 在 agent 作用域注册的工具），Skill 来自该作用域解析出的目录层，MCP 服务与资源服务来自该作用域贡献的 prompt sections；会话的 agent 已不在时，清单读会话自己记录的冻结方案，不拿宿主平面顶替；记录没有冻结过面时（没有方案、方案损坏、组合时没有要求库存）这次读失败并说明缺的是哪条记录，不画成一张空表。目录取自会话头，不取运行时的当前工作目录。某一来源读不出时整次读失败，不做部分成功的响应：页面在表格上方报告这次读取失败并给出原始错误与重试，上一次成功结果保留；不画错误块，也不把没读到的供给画成空表。清单没有任何条目时它说「宿主没有声明任何能力条目」，读成功而筛选无匹配时说「没有匹配的能力」，两者不互相顶替。默认、类别与 MCP 来源三层的持久规则在设置入口的「继承规则」窗口里编辑，与行上的决定分开；对象层规则的移除就是保存格选「自动」：这一维随记录撤销，记录为空时条目一起消失，不需要第二个入口（见 [能力面：概念契约](capability-surface.md) §8.2）。

筛选不再另开小窗：搜索、能力类别与能力来源在同一条工具条上收窄同一张表，一个筛选的取值在另一个维度里不再匹配时被撤回，而不是把表清空；表身默认按供给顺序列出，每个能比较值的列表头都提供排序：点一次升序、再点降序、第三次回到供给顺序，比较的是这一列显示的词而不是它由哪个字段派生（`src/client-capability-sort.js` 拥有这三态，页面只交出显示值）；回执列每行是一整句话，因此不参与排序。排序是显示决定：不写保存格、不写本会话记录，切换会话即回到供给顺序。清单逐行勾选多个条目，表头不提供全选；批量设置只对已勾选的能力行生效（服务行由它自己的保存格编辑那条规则，批量不写它），把每个目标的一个维度写成一条记录、一条回执，两维都选「不更改」时不写入而页脚仍给出这一句结果。来源关闭优先于子项，但子项偏好仍保留。绑定组只在会话入口出现，没有条目时也是一张零行空表。基础 REPL 公共能力不列为受管设置项。

提示设置页使用固定功能导航与单项编辑的两栏结构，导航仅包含“初始提示”“提示恢复”“输出节选”，没有编号或新增条目动作。名称旁与摘要复用同一保存状态判定：已选用、未选用、已暂停、沿用 DSH 或未确认。初始提示随能力配置应用，提示恢复与输出节选各有独立开关；总开关关闭时保留选择并显示暂停；状态与导航选中高亮分开，不断言现有会话已同步。短名称作为可访问名，状态作为可访问描述；窄容器使用三条全宽紧凑功能行，名称在左、状态在右。能力说明设置默认提供方式，常用集、使用统计与预算各自选用，分配依据、额度与只读分配预览直接展示。分配只影响 adaptive，显式完整说明不会被预算降级。提示恢复和输出节选分别有独立开关，关闭不清除额度，不依赖能力管理。统计页先选择观察会话作为观察锚点，统计表与预算预览都按它的能力清单展示，统计范围切换该会话的当前工作区或全部工作区；已有记录但家族尚未结算显示“已有记录待结算”，尚无记录显示“暂无样本”，两者显示破折号而不是零；只有可计量的窗口才显示数字（真实的 0/N 与 0% 保持数字），窗口证据不完整或容量超限同样显示破折号和状态。采集开关独立于统计消费，窗口、最低样本数和百分比阈值放在“统计设置”中；保存前校验正整数窗口、最低样本不超过窗口与 0–100% 阈值，无效数字草稿不阻止关闭采集。

配置页采用左配置库、右详情；唯一“保存当前设置”与导入、配置库更多操作位于列表下方。命名保存、重命名与会话复制仅在对应动作后展开；列表可在只读状态浏览，写入遵循公共 settings 资格。详情显示可复用设置摘要与应用按钮，配置库更多导出全部、详情更多导出所选，导入仅加入库。应用用一次原子 mutation 更新保存设置，读回冲突不能显示成功；从会话复制只读取已证明的 frozen.configuration，不复制统计、变量或执行状态。已有会话观察和明确刷新位于独立折叠入口。异步导入遇到只读、关闭插件或卸载永久失效，即使资格恢复也不提交迟到内容。详见 [ADR 0040](adr/0040-separate-capability-configurations-from-session-observations.md)。

页内保存状态来自真实 pending/status 和 settings 资格，说明保存设置供新会话采用；已有会话保留冻结环境，需要明确刷新。任一能力与上下文功能选用时可观察冻结来源，全部关闭时取消方案读取；目录观察与手动配置独立。插件关闭、设置关闭与 transport 释放取消请求，迟到响应不能恢复旧状态。所有开关使用 DSH 尺寸与主题 token，按钮文字居中，边框轻量；会话能力面板的八格清单（对象、类型、来源、两个保存格、两个本会话格与回执）在窄容器中分行，配置页堆叠。

能力与上下文提供独立的“刷新会话能力”操作，必须明确选择活跃 PTC 会话；“重新读取目录/方案”只观察状态。星光菜单的同名操作与“编写新绑定”“修改绑定”共用输入框保护，只将 `/capabilities refresh` 填入空输入框并关闭菜单，由用户发送；已有草稿保留。设置按钮通过宿主 `commands.execute` 提交命令，不发起模型任务。关闭能力管理后仍可主动同步关闭配置，此时回执报出能力关闭并说明会话沿用宿主能力，不声称会话能力已更新；回执区分“能力与上下文”总开关与能力管理开关两种关闭原因。冻结方案观察跟随各独立功能的选用状态。关闭 Global User Bindings 只隐藏绑定操作，保留星光设置与刷新。未确认目标、命令不可用、只读设置或插件关闭时不能刷新；取消、断线、preset 改变、切换会话或卸载使迟到回执失效。Host 回执区分已接受、通知待首次接受、能力关闭与失败，取消只停止等待，需重读状态确认实际效果。

会话能力面板直接写，不暂存：能力行的本会话·启用格与本会话·披露格各是一个下拉（值列写这一格自己的记录；由 server 层记录作答的那一维写 `继承`，回执列点名那一层，见 [§4](capability-surface.md#4-页面形状与入口)），一格一个决定，点选一个与当前记录**写下的字**不同的值即向本会话日志追加一条 `/capabilities set session <id> <dimension> <choice>` 记录（同一个字不写；记录写 `automatic` 时值列也写 `automatic`，改回别的字就是要写），写不进去时命令通道的拒绝原文成为底栏回执（`src/client-capabilities-view.js` 的 `record`；[§5 写通道](panel-concept.md#5-写通道)）。行不可展开，七列分别陈述两个地址的四个维度，外加一列回执；保存两格在会话入口是只读文本，不提供控件。本会话这一列先由样式陈述状态、再由词陈述：行左缘的色条、启用格里的圆点标记与控件自身的填充和边框，共同给出 `enabled`（成功色实心点，下拉控件的填充与边框取成功色）、`closed`（错误色斜线点，该行的名称与来源同时降级显示）、`automatic`（业务色实心点，同取业务色）、`inherit`（中性空心点、次要文字色，控件不带状态填充）四种读法；词保持标签文字色且不加粗，状态色只落在控件外观上，所以状态不靠给文字染色；绑定行同一格按 `use`/`skip`/`damaged` 使用同一套标记，`use` 的开关取成功色填充与边框。披露格只用主/次文字色区分「这一格自己记录了决定」与「继承自上层」，服务行的「各成员自定」保持次要色。行、格与标记携带同一个状态值（`data-session-state`、`data-state`），状态因此既是读得出的画面，也是可断言的 DOM 事实（`src/client-capabilities-view.js` 的 `sessionStateOf` 与 `sessionAvailabilityCell`；`src/client-styles.js` 的本会话状态规则）。保存·启用格也陈述它自己那一个字并带同一个状态值：会话入口这一格只有这个词，渲染成与状态同色调的胶囊标签；设置入口这一格是下拉控件，填充与边框取成功/错误/业务色而文字保持标签色，于是没有本会话列的设置入口同样看得出这份记录把哪些对象写成关闭，而「保存·关闭＋本会话·继承」这一行因此读得出「关」。保存·披露格陈述五种披露字之一，不带状态值：没有一个选择器按它上色，加一个没人观察的状态值不陈述任何东西。保存列的色调只让保存列自己的词更快被读出，不表示这一行在本会话里得到什么：保存条目、类别规则与 `mcpServers.<server>` 规则在运行时谁压住谁属于解析（capability-surface §8.1b、§8.1c），既不上屏也不上色。工具栏放搜索、类型筛选、来源筛选与“批量设置”入口：入口显示已选数量，未选择条目时它仍可点，弹窗按 0 个目标打开，确认写入 0 条并由底栏给出这次批量的回执。底栏只放最近一次写入的回执。绑定行提交时那一行标 `aria-busy`；能力行的本会话·启用与本会话·披露各是一个下拉、各占一格，服务行只有本会话·启用一个下拉，披露格写「各成员自定」，提交不改动其他控件，每次写入各自持有取消信号；会话切换使在途写入与迟到回执失效。面板没有整块只读区、不禁用控件、不画警示横幅：能力与上下文暂停或能力管理未启用时行与控件不变，命令通道的拒绝原因成为回执。绑定行不属于这套能力选择：全局绑定开关只决定供给里有没有绑定条目，绑定组本身恒在；控件没有可写性分支，`/binding` 未在本会话列出时行仍照常可点，命令通道的拒绝原因成为回执。共享 Select 使用居中的 SVG 箭头，Radix 继续拥有键盘、焦点与独立 Portal。

工作台的绑定组列出全局目录供给的绑定条目和本会话对每条的取用状态，每行一个控件，只有三种读法：“使用”“不使用”“记录损坏”，三种都可点击；某一行提交中时只有那一行标 `aria-busy`，其余行照常可点，每次写入各自持有取消信号，互不打断已经提交的命令（`src/client-capabilities-view.js` 的 `record`、`sessionAvailabilityCell` 与 `sessionDisclosureCell`；`test/client-runtime.spec.js` 的「binding rows record their adoption through the `/binding` command, including a damaged record」与「a session capability write in flight leaves every other control usable」）。控件不另开写通道：点击提交的就是人类输入的同一条 `/binding use|skip <id>` 命令，之后按同一份会话能力目录回读。绑定组恒在：行可以为零，零行就是空表，不配一句解释（`src/client-capabilities-view.js` 的绑定组 section；`test/client-runtime.spec.js` 的「the binding group is always rendered, with the same columns and possibly no rows」）。`/binding` 未在本会话的命令目录列出时，行仍照常列出，控件照样可点：命令通道自己报出的拒绝原因成为底栏回执（`src/client-transport.js` 的 `createCommandAccess` 在命令不可用时抛出 `/${name} is unavailable in this session`，`src/client-capabilities-view.js` 的 `record` 把它渲染成 `capabilities.quick.writeError`），面板不预先禁用任何控件——控件没有失败分支，见 [§5 写通道](panel-concept.md#5-写通道)。提交后 `/binding` 命令返回的回执原文渲染在面板底栏（`src/client-capabilities-view.js` 的 `.ptcPlusSessionCapabilityFooter`，经 `capabilityCommandText` 保持原文），其中 `Whether the worker installed the entries this session still uses is reported with the next accepted cell, not by this receipt.` 照原文显示，不被丢弃（该回执是 `/binding` 返回的英文原文，面板不翻译）。

`/capabilities refresh` 与不带写入记录的状态回执使用独立的 13px/20px 单行提示，只显示当前界面的结果文案，不显示命令标题、重复状态或原始结果入口。运行、待生效、能力关闭和失败保留各自的真实文案，长错误可以换行；历史刷新回执的已记录通知文本同样转换为简短提示。带写入记录的回执（`/capabilities set …`）不是一条单行提示，而是一张卡片（`.ptcPlusCapabilityCommandNotice[data-kind=writes]`）：抬头按这次运行的条数陈述（`capabilities.card.writes`），下面逐行列出每条记录；同一窗口内相邻的写入只在最后一条上画这一张卡，中间隔着别的消息就各自成卡，找不到邻居的那一条仍画自己那一行。写入回执不受「首条人类消息之前隐藏」约束，刷新与发表类回执仍受它约束，空会话两类都不显示。能力查询保留命令卡片。`ptc-capability-catalog/v1` 结果默认显示条目数，展开后以有高度上限的可滚动表格显示列表；两列逐行重述面板的保存列与本会话的启用、披露两列（能力行两维、服务行只有启用；记录没写下的维度，保存列写 `automatic`、本会话列写 `inherit`），0.5.4 及更早的单选择词与独立规则形态仍按原样可读，词表外的形态不渲染表格；其他 JSON 显示详情入口，不直接铺在正文里。查询的原始结果单独折叠，在展开时显示完整原文，既不改写历史结果也不把成功回执当作完整值或模型投递的新证明。

## 可用设置

| 功能模块 | 分组 | 字段 | 说明 |
| --- | --- | --- | --- |
| 插件开关 | 开关 | `enabled` | 关闭后不注册 `run_code`/`edit_run_code`、不修改 system prompt、不创建 session runtime；保留设置 UI，Host 在下一允许步骤撤销旧 PTC 声明。 |
| 核心工作区 | REPL 语法 | `bindingUpdates` | 默认 `stateful`；同作用域的声明与赋值更新变量、函数、类和导入。选择 `protected` 后保护新建 const/import，并检测跨 cell 重声明。两种策略均支持静态 import/export。 |
| 核心工作区 | 状态与恢复 | `durableReplay` / `tipsEnabled` | 默认开启；控制 worker 重启后的状态恢复与失败恢复提示。 |
| 核心工作区 | 状态与恢复 | `tipCooldownMessages` / `tipEscalationFailures` | 同类提示间隔与详细提示阈值。 |
| 核心工作区 | 状态与恢复 | `unmeasuredCellLimit` | 连续第几个未测量 cell 触发丢弃（默认 2：第一个保留，第二个丢弃）；已证明 frontier 留给下一 cell 重放。 |
| 扩展与容错 | 工具扩展 | `userBindingsEnabled` | 默认开启，显式关闭仍有效；开启时加载跨会话 TypeScript helper，并在开关下方显示管理按钮，同时启用全局绑定工作台与 `/binding` Agent 编写入口。 |
| 扩展与容错 | 工具扩展 | `cordisToolsEnabled` | 默认关闭；开启后为 PTC agent 加入官方 Cordis 工具、指引与宿主提供的 companion Skill。优先使用 `dsh-doc`，兼容旧版 `cordis-plugin-development`，同目录的其他 Skill 不会被挂载。 |
| 扩展与容错 | 调用容错 | `autoDescribeRunCode` / `canonicalizeToolCalls` | 默认开启；允许缺少外层摘要的 `run_code` 执行，并修复 schema 可唯一确认的顶层 native 工具误调用。 |
| 界面与资源 | 界面显示 | `enhancedToolView` | 默认开启；关闭后注销 PTC Plus 的两个 keyed tool view，恢复 DSH 的原生工具视图。 |
| 界面与资源 | 界面显示 | `toolHoverPreviewEnabled` | 默认开启；控制执行行的悬停与键盘聚焦预览，即时生效。 |
| 界面与资源 | 界面显示 | `replViewEnabled` | 默认开启；控制顶级 REPL 页签，关闭时释放观察订阅，不影响设置中的全局管理入口。 |
| 界面与资源 | 界面显示 | `bindingAuthorButtonVisible` | 默认开启；控制输入框旁的 PTC Plus 快捷入口（全局绑定查看/启停/编写，以及直接打开完整插件设置窗口），不撤销 `/binding` 命令。 |
| 界面与资源 | 资源限制 | `computeMs` / `maxWallMs` | 单 cell event-loop active（包括同步阻塞）与总耗时预算；前者不证明 CPU 消耗。 |
| 界面与资源 | 资源限制 | `maxOldGenerationSizeMb` / `maxNestedRunCodeDepth` | kernel worker 内存与嵌套执行深度。 |
| 界面与资源 | 资源限制 | `maxOutputBytes` | 单 cell 日志与返回结果的合计字节上限。 |
| 界面与资源 | 资源限制 | `sampleBoundMs` / `workerReclaimMs` | 计算基线采样等待（未观察到的采样按未测量结算；transport 报告退出/断连/无法发送时仍走 worker-exit）；worker 关闭阶段上限（默认 5000ms、最小 1000ms；exit 确认与其后的输出关闭各自以此为上界）：cell 触发的 session kernel exit 超时保留 helper 并阻止该会话后续 cell；startup、idle 或输出关闭路径的失败，以及 binding console 与 candidate 只保留实例并在释放时报告。 |
| 界面与资源 | 资源限制 | `startupProbeMs` / `executionSeamTimeoutMs` | worker 启动探针上限；等待宿主执行入口的上限（只在插件激活或重载时读取）。 |
| 界面与资源 | 资源限制 | `maxValueNodes` / `maxValueEdges` / `maxValueArrayLength` / `maxValueBigIntDigits` | Value Graph 与大数组、BigInt 的返回上限；数组长度限制同时约束单数组和一份 graph 的累计槽位。 |
| 实验性 | 能力与上下文 | `capabilityManagementEnabled` | 默认关闭；开启实验性能力管理，冻结新会话的能力方案。 |
| 实验性 | 能力与上下文 | `capabilityBaseline` / `capabilityPolicy` | 可搜索的能力列表与独立可用性／说明规则；常用集 `capabilityBaseline` 在页面上没有编辑器，只在配置摘要里只读陈述，随配置文档变化；默认/类别/来源/单项覆盖，分配依据及预算分别选择。 |
| 实验性 | 能力与上下文 | `capabilityStatistics` | 实际使用统计与采集开关及样本窗口、最低样本数、完整披露百分比输入；无效输入不提交，关闭或无可用样本时保留手动基线。 |
| 实验性 | 能力与上下文 | `capabilityProfiles` | 最多 100 份命名能力配置；保存、重命名、删除、文件导入导出、原子切换与读取会话源设置。 |
| 实验性 | 能力与上下文 | `capabilityBudgetBytes` / `capabilityDirectoryBytes` / `capabilityRecoveryEnabled` / `capabilityRecoveryBytes` | 完整契约、导航及压缩后说明恢复的 UTF-8 字节预算；显式完整契约不截断。 |
| 实验性 | 能力与上下文 | `modelPreviewEnabled` / `modelPreviewTokens` | 独立选择模型展示的估计 token 预算，复用宿主 spill 服务，不改变完整程序值。 |

旧配置的五个开关（`looseTopLevelRedeclarations`、`looseTopLevelFunctionClassRedeclarations`、`autoRewriteImports`、`autoStripExports`、`autoSplitRedeclarations`）先由共享 resolver 迁移。完整策略映射到 `stateful` 或 `protected`；混合选择保留显式兼容态，只有该状态才显示旧控件。兼容态的统一策略控件显示“沿用旧版设置（尚未迁移）”，可直接选择“允许重声明和覆盖”或“启用名称保护”；选择后一次写入同时保存 `bindingUpdates` 并清除兼容标记，随后执行和模型指引采用相同的新语言策略，设置页恢复统一开关。仅查看设置不触发写入。

能力配置通过可搜索列表与独立可用性／说明方式选择编辑；默认、类别、MCP 来源、单项分别按维度覆盖。“由上一层”撤销当前维度的显式选择，“按依据分配”独立选用常用集、统计和预算。使用统计、提示恢复与输出节选分别设置，Client 负责序列化。统计数字输入保留未完成或无效草稿，失焦时仅保存有效组合；无效草稿显示错误，统计开关仍可独立保存并恢复最近有效的数字组合。方案展示通过公共能力 RPC 读取当前会话的选择原因、覆盖率、预算超额和待刷新状态，保存配置本身不等于旧会话已更新。

## enabled 开关与正文功能标记

保存设置后，Host 在 settings watch 中安装、卸载或重配置对应 owner。能力与上下文的独立职责输入用于新会话；已有会话保持冻结方案，执行 `/capabilities refresh` 后才同步说明、发现与执行成员。其他可重配置字段即时生效；`executionSeamTimeoutMs` 由激活期等待拥有，只在插件激活或重载时读取。已提交的 cell 的预算与策略固定使用提交时的配置快照，运行中的更新从随后提交的 cell 开始使用；worker 生命周期上界（`maxOldGenerationSizeMb`、`workerReclaimMs`、`startupProbeMs`）在 worker 创建或关闭时从当前配置读取；这不会替换 session-bound REPL 或已有 binding。`maxOldGenerationSizeMb` 在活动 worker 存在时因 Node 的创建期限制而拒绝并回滚，其他可重配置字段照常交给 owner。关闭后唯一的宿主副作用是注册 settings 命名空间，
保证设置卡片仍然可读；此时只有 `enabled` 可写，其他控件被禁用。运行时重配置失败时回滚到上一次已应用值。

`cordisToolsEnabled` 默认关闭并即时生效。它不切换 preset，而是把官方 Cordis 工具、owner guidance 与选中的官方 companion Skill 作为一个 agent-scoped mount 加入或移出同时暴露 `run_code`、`skill` 工具与 preset/Skill service 的 PTC agent；顶层仍只有 `run_code`，编辑器通过程序内的 `tools.edit_run_code` 调用，普通 agent 不继承。暴露面齐全但挂载失败时，启用会完整回滚；agent scope 缺少 companion surface 时只是延后，不报错也不发布。完整运行要求见 [运行时参考](runtime-reference.md)。

## 全局用户 Binding 工作台

`/binding new` 和 `/binding edit` 的历史命令处保留原始需求、状态和错误说明。候选被接受后，完整源码、模型上下文与保存/启用/丢弃操作由官方 `conversation.input.dock` 在当前输入框上方承载；历史条目只提供该请求自己的只读来源。公开 dock 内的零高度自有锚点定位 Portal 内的 fixed 悬浮预览，避免宿主裁切与层叠覆盖；只在预览可见时跟踪自有锚点和 visualViewport 的几何变化，可用高度不足时收为标题栏，仍可放大审阅，不测量或改写宿主祖先与滚动容器；展开和折叠不改变对话或输入框高度。该贡献排在普通 dock 内容之前，预览向上展开。放大通过公共 Modal 或既有回退弹窗承载同一个候选内容与操作区；正文独立滚动，标题与底栏保持可达，Escape、遮罩或独立缩小按钮返回预览，关闭按钮则隐藏面板；尺寸切换和关闭按钮之间留有间距。弹窗只在当前输入入口可见时显示，宿主接管时隐藏并保留展示选择。整条标题按钮支持点击与 Enter/Space，箭头随折叠状态变化；菜单条目与焦点恢复只操作插件自有内容节点，定位由公开 Menu 的 anchor/getAnchorRect/portal 契约承担；没有 children 的历史 primitive 使用自有菜单兜底。设置窗口的初始焦点使用 `data-modal-autofocus`，焦点回环交给 Modal；没有 composer 焦点接口时返回自有入口，不寻找宿主编辑器。输入框只保留一个星光入口：首轮前即可通过官方 Menu 悬停、点击或键盘查看全局绑定、切换启停及打开完整工作台；设置条目直接打开复用设置卡片表单的应用内窗口，关闭后将焦点还给仍可用的星光按钮；编写命令可用时显示“编写新绑定”，并在同一个 Menu 内提供“修改绑定”第二步来选择已有条目。该入口与头部标识、REPL 页签同属 PTC surface：只在当前会话使用 `ptc` 或兼容 `code` preset 时注册，其他 preset 既不显示入口也不读取该会话的命令目录。该入口以插件署名提示说明来源与用途，有草稿时改为提示待处理草稿。有草稿时显示数量角标，草稿在独立分组中选择。当前 Host 每会话只保留一份候选，菜单不列出过期历史；隐藏编写快捷入口或命令服务缺席不影响已有草稿的访问。关闭和重新打开只改变展示，不撤销候选或待决 RPC。保存或丢弃确认成功后面板自动关闭；失败和结果待确认时保持用户的显隐选择。候选身份、写资格和异步结算由一个 Client review controller 复用 draft projection 与现有 RPC owner，页头不再提供第二套当前写操作。实现细节与验收证据见[Binding 审阅位置设计](binding-review-placement-design.md)。

`userBindingsEnabled` 关闭时不渲染任何 Global User Binding 管理界面，Host 也不注册对应 RPC 或 Agent 命令。开启后，REPL 页签中的“全局绑定”和设置管理按钮打开的大尺寸应用内弹窗复用同一个 `UserBindingsWorkbench`。设置卡片保留开关与管理按钮，不嵌入编辑器。普通管理不依赖当前存在 PTC 会话；Agent 辅助编写仍使用当前可用会话的 `/binding` 入口。

工作台默认载入首个条目，目录支持名称过滤和启停开关。内容依次为“接口声明”“模型上下文”“实现源码”“代码控制台”“条目配置”。接口只展示源码派生声明；实现源码默认折叠、只读，展开后使用公共 `CodeBlock` 提供 TypeScript 高亮与复制。点击“编辑”后开放源码与条目配置；源码使用 CodeMirror 提供高亮、行号、撤销与重做，保存或取消后恢复只读。模型上下文可直接修改，首次改动进入编辑状态，并在条目顶部显示验证、保存和取消操作。只改模型上下文保留接口预览，其他字段变化撤销旧派生声明，验证后再展示；草稿声明不证明模型已接收。操作反馈占用稳定位置，等待 RPC 不淡化整个工作台。目录保留 `.ts` 导入，保存保留 revision 校验。桌面使用目录与内容两列，窄容器改为单列；弹窗内部滚动，支持 Escape、关闭按钮和键盘焦点回环。显式关闭后，焦点返回最近一次打开或恢复弹窗时仍连接、可见且可用的键盘控件；从输入区打开时，该控件失效则回到可用的作者入口。临时隐藏保留返回目标并让宿主保有焦点，恢复时 body 不覆盖已有目标。

“模型上下文”编辑 `modelContext.includeDeclaration` 和 `instructions`，对应“将接口声明提供给模型”和“给模型的提示词”。声明开关默认开启，只控制已有源码派生接口的注入；非空提示词独立注入，最多 4096 字符，Host 同时检查完整启用集合的 16384 字符模型内容预算。新会话首轮及会话中途保存或启用后的下一次请求均使用当前配置，不等待绑定激活。候选历史和命令卡片保留接受时的字段；草稿保存、取消、重新加载与 revision 规则覆盖源码和提示词。取消声明勾选且清空提示词可省略模型上下文，不关闭绑定激活。

代码控制台直接执行当前条目的未保存源码草稿。用户可输入 `readText("./example.txt")`、声明变量或使用顶层 `await`，通过运行按钮或 Ctrl/Cmd+Enter 执行；下一条命令可继续使用临时变量。控制台通过 `console-run` 取得 Host 生成的 opaque environment handle，并以 `console-release` 释放；单次候选导出调用通过兼容的 `run` RPC 提供。控制台 worker 使用共同 root 编译与逻辑状态机制，源码草稿使用共同模块编译入口，Node REPL 承担底层求值；它不连接 Agent kernel，也不写入其 journal。模块导出可直接按名称调用，相对 import 从 binding 存储目录解析。运行、停止、重置环境、清空记录分别是独立动作；折叠不重置环境。普通语法或运行错误保留状态和此前修改，停止、超时、输出超限与 worker 故障会释放环境。执行代码具有 DSH 进程的 Node/OS 权限，这种状态隔离不构成 sandbox。

首次执行才创建 worker。源码草稿改动后的下一次执行、切换条目、保存修改后的源码、离开工作台或手动重置都会清空旧环境。连续 10 分钟没有执行代码时自动释放，输入输出记录保留；下一次从当前草稿开始，绝不自动重放旧命令。Host 最多保留 4 个临时环境，每个环境一次仅执行一个命令，并沿用 `maxWallMs`、`maxOutputBytes`、`maxOldGenerationSizeMb` 和 `workerReclaimMs`。源码与单次命令各限制 1 MiB；Client 最多保留 40 条、合计 131072 个 UTF-16 code unit 的展示记录，单条最多 65536 个，截断有明确标记。关闭全局绑定功能或插件时释放全部临时环境。

每次执行的命令与输出分开展示。输出沿用会话工具结果的灰色背景、边框和 12px 圆角，带独立标签；长结果在至多 240px 高的内容区内滚动，窄屏自动换行，错误使用错误色。设置弹窗与 REPL 页复用同一输出组件。

Client 的管理操作由 `src/client-rpc.js` 通过 DSH Remote `ptcPlusBindings.invoke` 发给 Host owner；Gateway 使用既有 `/api` 通道，Connection 在分派前执行 Host/Origin 检查与浏览器认证。Client 不直接读写 `$DSH_HOME/ptc-plus/bindings.json`，不自行判断冲突，也不把 settings 同步当作通用 RPC。Host 返回 revision、结构化条目视图和错误；外部文件变化或过期 revision 会拒绝写入。编辑中也可重新加载目录与 revision，保留未保存的源码、条目字段和编辑器状态，再由用户明确重试保存；刷新不自动重复写入，也不把磁盘内容覆盖到草稿。

保存 revision 随已加载源码保存，单独更新目录不能使缓存源码取得更新的保存资格。非编辑状态重新加载时，同步选中条目的源码、声明和编辑基线；条目已删除则清除选中内容。编辑中重新加载会保留草稿，更新保存 revision 和取消编辑后的基线；取消时显示最近读到的磁盘条目。目录与条目读取的 revision 不一致时保留原状态，提示再次重新加载。过期请求和已释放工作台的响应不能覆盖当前内容。重新加载相同源码保留临时控制台环境，源码变化或条目删除则释放环境，不自动执行命令。

手动保存区分创建与编辑：请求显式携带 `intent`（`create`/`update`）、`originalId` 和 `expectedRevision`，由 Host 校验写入资格，Client 不以按钮禁用代替该校验。新建填写已存在的稳定 ID 时 Host 报冲突，Client 保留原条目与用户草稿并显示错误，用户重新加载目录后再决定是否重试；编辑只更新加载时的原 ID，不会静默变成创建或覆盖其他条目。稳定 ID 在已存条目的普通编辑中只读，新建时仍可填写；不提供重命名。

工作台的编辑文档身份与表单文本分离：`draft.id` 只是待保存数据，输入条目字段不重建源码编辑器或代码控制台，光标、选区、撤销历史和临时计算状态都保留；只有显式替换源码环境、切换条目、保存修改后的源码、真实重置或卸载才释放环境。全局管理弹窗的挂载生命周期同样与 composer 的临时可见性分离：宿主审批等交互暂时隐藏普通输入区时弹窗隐藏但不销毁，恢复后显示同一份未保存文本；显式关闭、功能关闭和 owner 释放仍释放资源，隐藏不恢复已撤销的 Host 写资格，也不在审批界面叠加操作。

全局目录读取由一个 owner 拥有，消费面通过 `claim()` 各取一份独立来源：同一来源内读取按最新一次失效（含中止前一次请求），写入串行，`connection/reset` 重置，卸载时释放；快照通过订阅发布，消费方不再自持 epoch。因此头部弹窗、工作台、REPL 页签与编写入口各自跟随自己的读取，一个面的迟到响应不会覆盖另一个面的快照，也不会恢复已撤销的写资格。会话观察（`ptcPlusRepl` projection）是另一种事实，继续按各自的 surface generation 失效，不与全局目录共用一个 epoch。

PTC session 的头部弹窗在功能启用时增加 Session 与 Global 页签。Session 保留当前可复用 binding 的只读检查；Global 只读展示持久化目录的启停状态，可按需展开精确源码；修订入口由 composer 星光菜单统一承载。头部摘要在 Session 显示可复用绑定总数，在 Global 显示目录条目数；数据不可用时保留空摘要行，切换页签不改变头部高度。目录条目数与“启用”状态不证明当前会话已成功激活。composer 已有非空草稿时保留原文并显示反馈；公开接口不提供 focus 时，Client 不访问宿主 DOM 强制聚焦。名称和成员被限制在各自 grid 列内，长名称与成员列表提供完整 title。窄弹窗不复制设置工作台的完整编辑、候选运行、启停、导入或删除功能。

接受候选时，Host 生成不可猜测的 locator，并把 locator、精确 candidate 源码和请求/命令身份放入接受结果的私有 metadata。`ptcPlusBindingDraft` projection 分别拥有可写草稿定位与只读历史；历史源码不从当前 catalog 重读。管理 Remote 不提供 caller/session identity，所有草稿操作凭 locator，不信任 payload session ID。Binding 命令卡片通过公共 `conversation.chat.commandview` 的 `binding` key 接管宿主命令行，直接读取宿主折叠后的 CommandNode，不注册 turn-tail 展示或重复关联命令事件。当前 dock 使用公共 `Button` 和 `CodeBlock` 呈现保存、丢弃与源码，历史请求复用只读源码展示；缺少原语时才降级。两处模型上下文以接口声明状态标签和完整提示词组成只读区，不显示禁用复选框。源码区不嵌套另一层卡片边框，已结束状态紧凑排列，源码可通过原生 details 继续展开。

“保存为停用”和“保存并启用”均原子认领草稿并校验 catalog revision，后者同时写入启用状态；两者都不运行候选。并发丢弃返回 busy。保存/丢弃确认成功后关闭当前面板并撤销操作入口，历史请求仍保留精确源码和结果；Host 的公共 action notice 引用接受结果，供日志 projection 和卡片重挂载恢复。保存回执不宣称当前会话已激活。回执未持久化且 Host 已重启时保持未知，不凭空 locator 猜测保存。目录冲突会重读 catalog、draft 和 review，保留仍有效的草稿供用户重试，不自动重复写入；权威空 draft 才撤销操作。会话结束、功能关闭或 agent disposal 撤销内存 locator；正常轮次结束只撤销未完成交接资格，已经接受的草稿继续等待用户决定。

编写中、就绪、保存和丢弃等 chrome 从结构化事实在渲染时通过 `settings.ptcPlus` 翻译，已有回执随 locale 切换。Host admission 只返回 `kind: success`，非 GUI consumer 仍能观察成功结算；历史成功 text 不参与状态渲染。原始错误、用户需求与候选源码保持原文。

`enhancedToolView` 默认开启并即时生效。开启时 PTC Plus 通过公共 keyed tool-view surface 为 `run_code` 与 `edit_run_code` 提供增强行，并在可用时使用 DSH 公共 `DisclosureRow`/`CodeBlock` primitive，缺少某项 capability 时使用插件自有的等价降级；关闭时立即注销这两个 keyed view，由 DSH 的原生工具视图呈现调用。该开关只影响 Client 展示，不改变工具、prompt、runtime 或 session 语义。composer 星光入口使用公共 `Menu`、`Tooltip`、`Toast`、`Modal` 和 `IconSparkle16`；设置窗口复用设置卡片的完整表单与写入 callback，星光菜单的“修改绑定”第二步继续使用同一公共 `Menu` 的条目、滚动与键盘语义。缺失 `IconSparkle16` 时降级为纯文本按钮，缺失 `Toast` 时使用插件自有的内联状态提示；缺失 `Tooltip` 时悬浮说明由原生 `title` 承载。

星光菜单的自有内容根拥有 13px/18px 基础字号与行高，停用组标题和绑定名称使用 13px，说明使用 12px、启停状态使用 11px；通过 portal 挂载后也不继承宿主的字号与行高。长名称和说明保留单行省略及完整 `title`。星光菜单通过公开 `Menu.children` 将目录滚动区与不收缩的底部操作区分开；只有目录滚动，四个操作和修改步骤的“返回”保持可见。启用条目优先显示，启用与停用标题带数量，停用组每次打开默认折叠；折叠行不渲染。启停后焦点跟随同一条目，条目进入折叠停用组时返回该组按钮，菜单关闭或外部已有焦点时不抢焦点。菜单实际获取和离开焦点的事件拥有恢复资格，待决请求期间关闭再重开也遵循当前资格；初次打开、步骤切换和归组恢复共用自有目录内的焦点显示操作，只调整该目录的 `scrollTop`，不调用祖先 `scrollIntoView`。短视口隐藏底栏的编写文字标题，保留分组的可访问名称和按钮。星光入口的四个动作（编写新绑定、修改绑定、管理全局绑定、PTC Plus 设置）由插件自己的动作区承载：`Agent 编写` 分组标题、两列网格及工具入口。公开 `Menu` 能挂载 `children` 时，该动作区放入其 `children`；缺少 Menu primitive 或已确认不挂载 `children` 时，同一份动作区交给 `src/client-primitives.js` 的自有 `MenuFallback`。列表通过 React DOM portal 呈现，以公开 `getAnchorRect` 和视口预算定位，保留分组、文案、顺序、设置座位提示与可用操作。

`src/client-host-compat.js` 以实际挂载输出判定 `children` 能力：首个 composer 入口在隐藏、非 portal 的 Menu 中放入插件自己的哨兵子节点，读取后丢弃探测。答案只记录一次，后续会话入口复用；未挂载或探测失败时不记录能力结论。该探测只读取插件创建的节点，fallback 的定位、滚动与焦点也由自有节点承担，具体边界见前述 primitive 降级契约。

悬浮窗里的条目启停不改变列表的可用性：写入由 catalog source 串行化、重复请求被丢弃，因此请求期间行不会被禁用（宿主会给禁用行降透明度）也不会插入“正在保存”行，避免整个悬浮窗在每次切换时闪一下；只有尚无目录可操作或读取失败时行才不可用。

`autoDescribeRunCode` 的设置名称是“允许执行缺少摘要的 run_code”，默认开启并即时生效。缺少外层 `run_code.description` 时，调用使用派生参数通过本地 DSH 校验，备用摘要仅进入 presentation metadata；关闭时由 DSH 校验原始参数。两种状态的模型请求保持字节稳定并包含 required `description`，原始调用参数、已有摘要、cell 源码和嵌套 native 工具参数保持不变。

设置卡片、正文 tool view 与 REPL 可复用 binding 卡片的全部文案都注册到 DSH client locale 的 `settings.ptcPlus` 命名空间，随当前界面语言在中文与 English 之间切换；字段名称与说明的两种语言文本同样来自 `internal/config-spec.js`（`label`/`labelEn`、`description`/`descriptionEn`，某一字段的说明要么两种语言都有，要么都没有），展示 chrome 文案由 client half 拥有。稳定 REPL 指引不承载 UI 品牌名。启用且会话选择 `ptc` 或兼容的 `code` preset 时，`conversation.session.header.actions` 以稳定 id `ptc-plus-active` 显示简洁的 `PTC Plus` 标识；视口不超过 560px 时隐藏该可选标识，为原生页头操作留出空间，会话绑定继续从 REPL 页签访问。preset 与 binding inventory 优先读取 session slot 的公共 `useProjection`；只有 preset 在缺少 projection 时可读取旧宿主公开会话摘要，binding inventory 不回退。关闭时不注入任何 PTC 指引或工具 surface。

绿色 `PTC Plus` 活动标识支持鼠标悬浮、键盘聚焦和点击：悬停停留 150ms 的意图延迟后展开，鼠标从触发器移向卡片时，与星光菜单和执行预览共用预测锥。离开入口前的最后位置与浮层近侧两个角构成三角形，锥内移动不切换，移出或停住 300ms 后切换到当前指向的入口。离开卡片后仍有 200ms 返回宽限；点击可固定卡片、再点一次关闭，从而点击打开的卡片与键盘聚焦打开的卡片都不随指针离开而关闭；点击别处关闭，Escape 关闭并把焦点还给标识。因此页头里扫过的指针不会留下悬浮卡片。卡片通过浏览器 Popover top layer 脱离普通 stacking context，按触发器和当前视口的可用空间在上方或下方定位，因此不受会话侧栏覆盖；长列表只在卡片内部滚动，滚动只按动画帧重算一次定位。卡片展开只按打开动作读取全局目录，不轮询；切换到全局页签时重新读取一次。变量、函数、类和导入使用可区分的类型色彩。卡片通过标准 `useProjection("ptcPlusRepl")` 读取公共 session projection，展示当前 runtime owner 已证明可供该 agent 后续 cell 复用的 binding 名称、类别、单行定义预览、原始行列，以及该身份被后续 cell 复用的次数；卡片摘要同时给出同一口径的总复用次数。点击整行即可在卡片内展开有界 TypeScript 声明源码，并以抽屉式过渡动画显示。候选来源由 AST preparation 从 cell 文本确定，BindingCatalog 只按实际提交的声明和写入更新定义；重放沿用相同执行证据。赋值即使不改名，也可能改变定义来源，使旧 inventory 的观察请求失效。来源更新不读取值、不执行代码、不触发 getter。Host 在每个结算结果的并行私有 `meta.dshPtcPlusBindings` envelope 中写入 runtime generation 和完整的 value-independent inventory；最多携带 128 项、名称最长 128 字符、每段声明源码至多 1024 个 UTF-16 code unit、声明源码合计至多 16384 个 code unit，同时保留精确有效总数和省略数。volatile cell 的 live binding 只在其精确 provenance 仍属于模型可见 state frontier 时继续显示；restore、discarded settlement 或 model-visible surface contraction 会收缩 worker，在后续 cell 重新物化有效 binding surface 前显示不可确认。

清单按最近声明或重声明优先的栈顺序排列，同一 cell 内靠后的声明位于靠前声明之上。BindingCatalog 保留这个顺序，presentation snapshot 和 projection 原样传递，不根据名称重新排序。

投影通过 DSH 正式的 `tool/call.data.callId` / `tool/result.data.message.source.callId` 身份配对 `run_code` 与 `edit_run_code`，不依赖可选 `sourceEventSeqs`。它只接受当前 runtime generation 的 envelope，并在 `session/end-seed` 清除旧 lifecycle 的 live 证明；缺少、损坏、其他 generation 的 metadata、无关 tool result 与不影响 binding provenance 的 result-only replacement 都不能覆盖仍有效的最后已证明清单。若 surface replacement 遮蔽了声明 provenance，runtime 与 projection 共用的 model-visible frontier 判定会让相关 inventory 失效。缺少有效 metadata、projection service 或兼容 registration contract 时只显示不可确认，不主动读取历史、不迁移日志，也不影响继续会话。来源跳转要求 Host 提供打开 tool call 或 source location 的公共 capability；缺少该 capability 时，卡片只提供内联检查，不访问私有 store 或宿主 DOM。

`enhancedToolView` 开启且插件启用时，Client 通过公共 keyed `tool.call.toolview` 注册 `run_code` 与 `edit_run_code`，槽位优先级高于 DSH 的默认视图。任一开关关闭时立即注销两个增强视图，交还 DSH。这个正文 slot 只依赖 Host 提供的 key、`toolName`、`sessionId`、`useSessions`、运行中/已结算 `block` 与 `inspect` 公共契约。增强行保留 Code / Code edit 标题、可展开的原始源码（`arguments` 与 `argsRaw` 任一公共形态均可读）、结果、可见且可访问的运行/失败/中断状态和 Inspect 入口；在提供时优先使用公共 `DisclosureRow` 与 `CodeBlock`，缺少 `DisclosureRow` 时回退到插件自有行，缺少 `CodeBlock` 时回退为纯文本源码。`DisclosureRow` 路径把运行/失败/中断状态、摘要和已证明的功能标记放进始终可见的预览区，摘要可换行，功能标记独立排列在其下方；完成态由标题与摘要表达，运行/失败/中断状态由文字 chip 承担并保持可访问。插件通过公共 class 槽位让标题行按内容高度伸展，标题和图标与预览首行顶端对齐，摘要与功能标记之间保留 4px 间距；Host 继续拥有展开交互。Inspect 只出现在展开主体。`toolHoverPreviewEnabled` 默认开启，位于“界面显示”，关闭时即时取消待打开或已显示的预览，原行仍可点击展开。收起的可见工具行在指针停留 400ms 或键盘聚焦后打开紧凑预览；代码区支持横向与纵向滚动以查看完整源码，空间不足时优先显示代码，结果最多显示前 3 行，单行与字符预算进一步限制结果摘录，受限内容标明“部分内容”。预览采用单层主题背景、细边框、语言标签与底部展开提示，仅代码区接收鼠标事件，滚到边界也不会带动背景对话，其他区域的滚轮仍由对话处理。Client 通过原生 manual Popover 置于顶层，不支持时使用公开 React Portal；只从自有锚点、指针位置和预览节点定位；优先在鼠标右侧显示，右侧空间不足时回退到行的下方或上方，避开鼠标位置，按视口可用空间裁剪正文并保留底部提示，空间不足时不打开。一个工具预览 owner 为所有行共享被动 wheel/scroll 观察：收到代码区以外的事件立即隐藏预览并取消待打开计时，不取消事件、不重派滚轮或访问宿主滚动祖先；滚动停止至少 350ms 后，还需新的指针移动或重新进入行才开始下一次停留计时，静止指针不会自动重开。移出行且离开预测锥和预览区域、Escape、失去焦点、展开、触摸点击或卸载都会关闭；键盘聚焦打开后 Escape 不移动焦点。点击或 Enter／空格仍展开原行，完整已记录内容、复制与 Inspect 仅在显式展开后可用；展开时不显示重复预览，没有源码或结果时不打开空预览。查看增强行时，先展开宿主折叠的过程组。若宿主单独折叠程序调用，也要展开 `run_code` 程序行。预览与展开主体来自同一已记录投影，摘录不改变完整值、模型内容或执行结果，不调用 Inspect、Host 或执行代码。滚动与展示职责见 [ADR 0054](adr/0054-scroll-preview-source.md)。结果内容与原生 ioCard 采用相同的灰色圆角背景（`--dsw-alias-markdown-code-block` 加 12px 圆角与边框），失败态使用错误色文字；代码块的语言/复制栏保持原生 CodeBlock 的常亮可见；`检查调用` 入口采用原生 inspectButton 同款胶囊样式，默认 opacity 0，仅在卡片 `:hover` 或 `:focus-visible` 时淡入（opacity .1s），不触发任何布局位移。窄屏下回退路径的摘要允许换行。

功能标记不是计数，也不把“插件已启用”冒充成一次功能收益。Client 只在完整 v1-v10 journal 和对应附属 metadata 能证明时显示：自动改写 import（附模块名）、自动剥离 export、自动拆分混合重声明（附已有 binding）、带完整 target/derived-run/non-noop/可选恢复边界关系且与调用目标前置条件一致的安全编辑执行、成功的 `code.run`、由 `PTC-R002` 的 `warning/recover/rolled-back` 语义元组证明本次确实发生的持久重放，以及 `repl.state` 操作。Client 对 v4 同时封闭校验 `bindingPolicy`、`rewritePolicy` 与 `moduleSemantics`，对 v5 还要求 `userBindingsFingerprint`，对 v6 进一步要求 `userBindingsReusePolicy` 为 `fingerprint-v1` 或 `implementation-v1`，对 v7 还要求 `moduleSemantics` 携带可识别的 `importExpressionBoundary`（v1-v6 的 `moduleSemantics` 保持只含 `defaultExportBinding` 的封闭字段集），对 v8 还要求 `userBindingsShadowPolicy` 与 `userBindingNames` 通过封闭校验，对 v9 进一步要求已知的 `languageSemantics`，对 v10 还要求 `moduleTransform` 与语言契约匹配；任一缺失或畸形都不产生功能标记。进程保留或 discarded 状态不作为正文功能标记。普通变量或 function/class 重声明、顶层 native 调用是否来自 canonicalizer、`cordis_*` 成员是否由官方可选 Cordis mount 提供，以及是否实际选择了 prompt 恢复提示没有独立的 Client-only 事实，因此不根据可复制的代码形状、工具名前缀或设置默认值推测；恢复边界本身不展示。

正文工具行和头部 Session 清单不检查或改写宿主 DOM，不调用 Host、不主动加载历史。头部卡片只展示随结果持久化的名称与定义源码，不使用值预览；全局管理操作单独使用前述管理 Remote。这些展示不改变 canonical result、tool schema、system prompt、runtime context、journal schema 或迁移器，也不向模型公开状态。未知 journal 版本、未知 metadata 字段和损坏 metadata 只会让对应功能标记或 binding 列表缺席，不会隐藏源码或结果；无法脱离 session call identity 解析非空 v1 `confirms` 时同样只省略标记，不触发历史读取或迁移。因此 UI 是否安装、能否渲染以及用户是否悬浮、聚焦或展开正文行，都不会改变模型请求或会话继续语义，也不能作为在模型 surface 收缩后继续保留 runtime binding 的证据。

## REPL 顶级页签

Client 通过公开 `conversation.view` 注册 `ptc-plus-repl`（标签 `REPL`，order 50，排在宿主自己的页签之后：宿主对话为 0、实验性统计为 40，插件页签因此落在它们之后，不再插在原生页签之间）。注册作用域订阅 `sessions.list` 的当前会话及其 `agentPreset` projection face：插件与 `replViewEnabled` 开启且当前 preset 为 `ptc` 或 `code` 时注册，其余情况注销。会话切换、preset 改变、设置关闭和 provider/plugin 释放都会清理对应订阅与注册。DSH 拥有页签选择与注销后的回退；列表属于当前 browser Client，插件不创建多会话导航器。空会话的页签可见性仍由宿主 shell 决定。

REPL 根元素使用官方轨迹页同样的 `data-conversation-composer-overlay` 布局标记，由宿主提供满高视口并禁用对话宽度拖拽条；工作区内部滚动。仅在该页挂载期间，通过公开 `conversation.composer` chain 注册当前 session 专属的空替代项，隐藏普通消息输入框。宿主 overlay 保留原输入框与草稿，离开 REPL、关闭插件或释放 provider 时恢复。存在 `pendingInteraction` 时替代项不参与选择，审批、提问等宿主交互保持优先。插件不查询或改写宿主 DOM，不覆盖宿主 CSS。

REPL 是单页工作区，上方为“会话绑定”，下方直接展示完整“全局绑定”工作台，不设内部页签。会话区使用紧凑表格和相邻的绑定检查区；名称为普通等宽文字，类别为文字列。名称搜索与类型筛选只过滤已有展示清单，不请求更多观察数据；清单保留来源顺序，默认检查首个匹配条目。选中条目的定义、行列和值在检查区展示，定义使用公共 `CodeBlock` 的 TypeScript 高亮与复制按钮，缺少该原语时降级为原文。长清单在固定高度区域内滚动，窄屏将清单、检查区、全局目录和编辑器纵向排列；筛选或检查会话绑定不会重置全局编辑区。

“会话绑定”使用 `useProjection('ptcPlusRepl')` 展示名称、类别、定义源码、原始行列、复用次数和有界值预览，区块标题同时给出总复用次数。`dshPtcPlusBindings` metadata v5 与 projection state v5 在来源清单上增加每项 `reuseCount` 与顶层 `reuseTotal`，并保留可选 `observation`；v3/v4 metadata 仍可读，缺失的复用计数按 0 恢复。复用次数按 cell 编译后源码中的静态引用累计：一次结算 cell 对同一身份至多计一次，重声明、普通赋值与 `delete` 不计，执行未到达的引用仍计；`legacy-v1` 历史 cell 不提供引用事实，因此不计入。复用计数只属于 UI presentation，不是恢复证据，也不进入模型上下文。观察时间位于区块标题旁，值的截断状态标在对应预览旁，无法安全观察的值显示“不可读取”，尚无观察结果则显示“尚未观察”。定义仍为已记录的有界源码片段，复制只复制当前片段，不补读历史或执行代码。预览不表示完整快照，后续异步变化不会自动刷新这份观察。

空清单或恢复后暂无清单时只显示紧凑的全宽空状态，不保留空的表格与检查区。会话观察区通过 IntersectionObserver 和文档可见性持有公开 Remote `ptcPlusRepl.invoke` 的可取消 `watch` 请求，Host 最多接受 64 个观察订阅。只有 live cell 分派时仍有该 session 的可见订阅，才发送结算后的值观察名称。请求意外结束时清理该请求，并在仍可见时按 1、2、4 秒间隔最多重试三次；达到上限后停止计时，后续可见性或连接生命周期变化可重新尝试。区域离开视口、文档隐藏、连接替换、关闭页签开关或 provider 释放都撤销订阅和待重试计时器，旧请求结束不能撤销新请求。

清单可见但没有观察时，同一宿主认证的 Remote 通过 `observe` 请求一次有界读取。只接受现存、已结算且 surface generation 未改变的 worker，并校验请求清单与当前 binding catalog 一致；不启动 worker、不执行 cell、不恢复或重放历史。请求与 cell 共用队列及 readiness 握手，连同排队最多等待 250 ms。Host 最多接受 64 个按需请求，同一 worker 有活动读取时不再增加读取。结果只保存在对应 Client 清单的局部展示状态，不回写 metadata、projection 或日志；清单变化、取消及过期响应均不能恢复旧预览。不存在后台轮询。

新代际从 `stateful-root-runtime.js` 已提交的普通本地值生成预览，不执行来源 getter，也不为观察读取 import、关联 alias 或 ambient accessor。即使 cell 后续失败，已经成功提交的本地声明与实际写入仍可由最终 catalog 证明。旧原生 storage 继续通过 Acorn 分析成功执行的 lowered program：`var` 只读取 REPL context 的自有 data descriptor，`let`/`const` 通过有界 `vm.runInContext` 读取已证明的裸标识符，lexical storage 优先于同名全局属性。worker 启动时探测 await 程序的真实 lexical storage；失败只降级该旧路径的预览，不阻断执行。未证明名称不借用同名全局属性。值观察不调用 REPL evaluator、不改变最后求值结果、不开放调试连接。`node:util.types.isProxy` 在反射前排除 Proxy，包括 revoked Proxy；只预览有界原始值与数组的前五个自有槽，不触发 getter、原型读取、`toJSON` 或自定义 formatter。函数、Symbol、普通对象、模块 namespace 和无法证明 storage 的名称显示不可读取。

最多观察 128 个名称，每项文本最多 512 个 UTF-16 code unit。数组只按固定索引读取前 5 个自有槽位，空槽明确标识，嵌套值不展开；额外自有属性未被检查，因此即使短数组也保留不完整标记。除数组外的对象统一显示不可读取，包括普通对象、TypedArray、Buffer、String 包装对象和模块 namespace；预览不枚举任何值的完整属性集合。普通字符串提供有界文本预览；BigInt 在转换前比较固定范围，至多输出 128 位，超限只显示有界提示。Worker 在 100 ms 后停止新的 lexical read，单项 VM 读取上限为 25 ms。Host 最多等待 250 ms，随后显示没有预览的已结算结果。

执行 `done` 与后续 `observation` 是独立的私有消息。待观察名称先由 `createReplMemorySnapshot` 按展示清单的名称、定义来源、条目数量和源码总预算筛选，被省略的 binding 不占用观察名额，也不影响其他条目的预览。Host 先结束 cell 的计算预算、lease 与 journal 结算，再接收可选预览；遗漏、迟到或畸形预览不改变执行结果，不触发 worker 重启。预览按最终 catalog 的名称过滤，只附加到私有 UI metadata，不进入模型上下文、canonical value 或 journal，不作为 replay 或保留隐藏 binding 的证据。cold replay 不采集历史观察，restore/discarded 与原有 generation、模型可见 frontier 失效规则共用。完整边界见 [ADR 0024](adr/0024-repl-console-observation.md)。

250 ms 只是等待可选预览的上限，不表示 worker 已就绪。下一 cell 先经私有 `prepare` / `ready` 握手，匹配的首次 `ready` 才派发代码。`computeMs` / `maxWallMs` 预算通常在发送 `prepare` 前启动；仅同一 worker 已确认开始且尚未完成的观察暂缓计时，直到收到该观察的完成消息或匹配的 `ready`。按需读取通过 `observation-started` 确认，发送请求本身不提供预算豁免；迟到确认不能暂停或重置已经启动的预算。观察身份独立于 250 ms 的展示等待记录。等待期间仍可取消，并保留 session disposal 与 worker failure 的处理；过期、畸形或重复的就绪消息不能启动额外执行。后台用户回调造成的非观察阻塞仍会正常超时和重置 worker。

live 配置若因宿主能力缺失或 runtime 安装/重配置失败，会先回滚所有已创建或更新的 owner，再把持久设置回写为上一次已应用值；回滚写入失败时 Host 记录 activation diagnostic，避免静默把配置显示成不存在的 runtime。

## 能力面与批量操作

能力面只有一个渲染器（[`src/client-capabilities-view.js`](../src/client-capabilities-view.js) 的 `createCapabilitySurfaceView`），两个入口都挂它：会话入口固定本会话记录，设置入口固定新会话默认。列、词、控件与回执由该页声明，入口只决定写权、「本会话」两列与回执列是否存在——设置入口上这三列整列不存在。完整形状见 [能力面：概念契约](capability-surface.md)。

会话入口陈述七列（对象、类型、来源、保存·启用、保存·披露、本会话·启用、本会话·披露）并加一列回执；设置入口只有前五列。保存两格在会话入口是陈述、在设置入口是控件（服务行的保存·披露格例外：它陈述 `各成员自定`，没有控件，§8.1a）；本会话两格只在会话入口出现，是控件。设置不可用或插件总开关关闭时，设置入口的控件禁用而格子仍在；会话入口不这样：行与控件不随开关变化，写不进去由命令通道的回执说明。

“批量设置”是同一页的同一批决定：它把所选行各自被改的维度逐个写成记录——一行一个维度一条写入、一条回执——两维都选“不更改”时不写入，页脚仍给出这一句结果。默认与类别两层的持久规则不在行上，由设置入口的“继承规则”入口编辑；MCP 来源那一层由服务行自己的保存格写（它编辑同一份文档里的 `mcpServers.<server>`），继承规则窗口对已经存在的来源条目做同样的编辑。行的决定与这三层分开，保存选择只在新会话或明确刷新后生效。

提示设置的三个侧栏项在选用状态旁显示具体配置摘要，分别来自默认说明方式及其分配依据、恢复额度和输出额度；总开关暂停和未知配置保持明确标识。分配依据、额度与当前能力分配直接展示，统计设置同样直接展示。观察会话旁以灰色说明其只读统计与预算预览用途，窄屏可自然换行。

## 能力组合摘要与会话对照

“新会话设置”在五个页签上方持续显示，按能力配置、初始提示、提示恢复、输出节选、使用统计、提示文本六项排列。六个四字名称与编辑入口相同，同在一个容器里等宽排列：宽屏按 `repeat(auto-fit,minmax(150px,1fr))` 均分，720px 及以下单列（`src/client-styles.js` 的 `.ptcPlusCombinationChoices`）。初始提示对应现有首轮能力说明、常用集与预算，不编辑完整宿主 system prompt；其应用依赖能力配置，不新增独立开关。六个状态按钮只导航到已有编辑区，不增加互斥模式或保存来源。提示固定栏目选择由同一 Workbench 拥有，摘要的 aria-controls 直接关联具体编辑 pane。保存反馈由 settings owner 发布，读取不到配置时不把默认值标成已保存选择。总开关只暂停有效输入，摘要沿 `effectiveCapabilitySettings` 显示保留选择与暂停的区别。

“对照已有会话”复用唯一目标与正式刷新入口，不默认选中首个会话。计划观察不依赖子功能开启，只读设置也允许选择目标和重新读取。`describeSessions()` 用持有的实际 Session 沿 `planCommitted` 返回 `publication`；已记录仅证明方案消息已进入记录，不能证明模型已消费通知。界面分别显示冻结来源、临时覆盖、待接受通知与保存差异。历史方案缺少总选择时保持缺失并沿原代际解释恢复/预览，不以当前默认补齐。没有方案或读不到事实不计为零。

读取生命周期记录 pending、error 和对应保存配置身份。保存配置变化、刷新开始或读取失败使上次观察不能证明当前一致；旧观察可保留，但明确标为上次读取。取消与失败后可重新读取，迟到响应不能恢复已中止的读取；目标切换仅消费同一身份的方案。刷新仍通过 DSH 正式命令执行，重新读取不启动任务、执行计算或自动刷新。逐项方案仅显示明确目标。

选择旁的条件说明区分能力可用性与说明方式、采集与历史统计消费，以及保存偏好与实际参与分配。按需仍可发现和使用，分配只作用于最终 adaptive 且当前可用的能力，不关闭能力、不降级显式完整契约。来源关闭压过子项开启但保留偏好；管理关闭时页面照常陈述两列，偏好仍可编辑，只是新的决定要到下一次启用后才改变运行结果。恢复与预览独立，分别保留近期有效已展开 API/无 Skill 正文及完整 canonical 值/执行结果的边界；详细条件按需展开。

## Client bundle

浏览器入口为 `src/client.js`，构建为 `client.cjs`：

```sh
npm run build
```

`client.cjs` 保持 DSH ModuleLoader 所需的 CommonJS factory 格式，扩展名明确区分于包内 ESM 源码；公开入口仍为 `./client`。`package.json` 声明 `dsh.client` 与 `./client` export，并声明当前公共 UI 模块的依赖图。`npm run build` 从 `src/client.js` 生成 `client.cjs`，`npm run build:check` 比较确定性产物；`prepack` 会阻止陈旧 bundle 发布。

`npm run test:client` 使用 DSH 发布的 Cordis、SlotTestRuntime、renderer 和 conversation registry/assembler 验证激活、Location 关联、响应式更新和释放。产物测试（`test/client-bundle.test.js`）只断言构建产物契约：可加载、公开 slot 与 entry 身份、依赖边界和检出换行属性；它不读取 `src/client.js`，也不断言源码写法、CSS 数值或文案字面量，界面行为归运行测试。测试 loader 只适配发布的 ModuleLoader 格式，并为上游 test-runtime 缺失的两个源码引用暴露同一发布 renderer 的函数，不复制其行为。打包后的浏览器启动另由 `npm run test:client:web` 验证，前置条件与命令见 [安装指南](installation.md)。

`npm run test:client:layout -- --browser-channel msedge` 从真实 Client renderer 生成包含公共 Button/CodeBlock/Modal 和 CodeMirror CSS 的固定视图，再用 Playwright 检查 320、390、1440 px viewport 下的长中英文条目、58 条会话绑定、横向溢出、控件矩形与折叠区，包含 REPL 观察区、完整工作台和设置弹窗。截图和测量保留在 ignored `artifacts/binding-layout/`。这是几何与原生 details 验收；筛选、选中、编辑撤销、RPC、冲突、页签生命周期和 locale 行为由 `test:client` 执行，真实编辑器高亮、键盘操作、保存、宿主布局和主题由 `test:client:web` 执行。

## 回退

如果 DSH settings service 不可用，Host half 不会因缺少设置服务而加载失败：设置卡片不可用时直接回退为 composition `config`，
`enabled` 默认开启，运行时按 composition config 工作。

回退载体渲染同一个能力面：没有第二份清单、没有按 server 分组的列表、没有来源或策略选择器、没有单项详情。来源显式关闭是外层移除，优先于子项启用；默认关闭仍可由子项启用覆盖，二者不混同。回退载体挂的是设置入口，所以每一行只陈述它固定的那一个地址（没有本会话两列，也没有回执列）；默认、类别与来源三层的规则由「继承规则」窗口编辑。目录分别保留当前保存设置与冻结会话各自代际的事实；新保存规则不能把历史 scalar 来源改写成空结构规则。已证明的冻结 `managementEnabled` 决定是否预测来源关闭；管理未选用时保留关闭偏好、显示实际 Host 可用，不报待关闭。待应用的来源关闭由继承规则窗口陈述（页面没有子项详情）；正式提交和重新读取确认之后才改变生效状态。
