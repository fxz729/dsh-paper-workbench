# 安装、升级与自检

[返回首页](../README.md) · [Zotero 设置](zotero.md) · [独立窗口](../desktop/README.md)

## 选择安装方式

| 使用场景 | 准备内容 |
| --- | --- |
| 原版 DSH Desktop 阅读、聊天、摘录 | 本地插件包。无需编译客户端，无需 Zotero。 |
| 需要单独的系统窗口 | 安装插件后使用提供窗口接口的宿主，或按 [Windows 可选工具说明](../desktop/README.md) 建立单独副本。 |
| 使用 Zotero | 先安装插件。Zotero 桌面版需打开本地通信，另见 [导入与核对](zotero.md)。 |
| 需要聊天、翻译或手写 | 聊天使用本机 DSH 的模型与插件。翻译需要自己的服务配置，手写需要有效的 tldraw 许可。 |

已用 Windows x64 的 DSH Desktop 0.2.2-rc.5 和 0.3.0-rc.1 验证。包要求 Node.js 24.9 或更高版本，实测客户端内置 Node 24.21 或 24.22。其他系统与宿主版本请先在空白环境测试。桌面端和 Web 使用不同的配置目录。

## Windows 安装器

[下载 1.2.1 完整 ZIP](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.2.1/DSH-Paper-Workbench-1.2.1-Windows.zip) 并全部解压，勿直接在压缩文件中运行。先运行一次 DSH Desktop，再从应用菜单退出。双击 `Install.cmd` 核对安装位置并输入 `y`。找不到 DSH 时，将原版安装文件夹拖到命令文件上。安装完成后重新打开 DSH，在插件页确认启用。安装器会把包保存在 DSH 主目录下的 `packages/paper-workbench` 子目录，请保留。如果 Windows 或单位的安全策略不允许脚本运行，可改用插件页面添加安装地址。

首次打开文献库后，若需要 PDF 原生批注，可在退出 DSH 后运行 `Prepare-PDF.cmd`，核对所显示的工作台数据目录。它按需下载并安装 Python、uv 和 BabelDOC 组件，检查 PyMuPDF，不会提交翻译任务。独立窗口需要匹配的 Windows 客户端，见 [Enable-Window.cmd](../desktop/README.md)。不要同时启动两个 DSH 操作同一份文献。

## 直接从插件页安装

在 DSH 插件页选择添加插件，粘贴以下完整链接，核对包名和来源，安装启用后从应用菜单退出并重新打开。

```text
https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.2.1/fxz729-dsh-paper-workbench-1.2.1.tgz
```

## 手动安装本地包


1. 旧用户先保存批注并退出阅读窗口。备份整个文献目录，包含以点开头的文件、元数据和回收区。保留原 DSH 配置与会话。若正运行翻译，请等当前文献完成后再升级。
2. 将 `fxz729-dsh-paper-workbench-1.2.1.tgz` 存到长期保留的目录，**无需解压**。本地文件安装可能会在依赖清单中引用此路径。不要直接复制 `dist` 或覆盖 `node_modules`。
3. 在 Desktop 的**插件**页查看已安装列表。若有上游 `@ggboy123/dsh-paper-reader`，先停用，避免同名路由冲突。如果已安装工作台，用同名包替换或先移除插件，保留文献数据。
4. 在插件页选择**添加插件**，选择本地包或填写其完整路径。若该版本只接受包说明符，使用 `file:` 加绝对路径，例如 `file:C:/DSH-Plugins/fxz729-dsh-paper-workbench-1.2.1.tgz`。确认来源和名称后安装并启用。首次安装需要联网取得依赖。
5. 在**应用**菜单选择**退出**，再打开 DSH。窗口的关闭按钮可能只是隐藏到托盘。左侧应出现**文献工作台**。

### 已验证的 Windows 命令行安装

原版 DSH Desktop 使用安装目录内的 dsh.cmd 管理自己的 desktop 配置。独立安装的 Web CLI 可能拒绝管理 desktop。**先运行一次 Desktop 完成初始化，再从应用菜单完全退出**。把下面两个变量替换成你的实际安装目录和插件包路径。

```powershell
$desktop = 'C:\Program Files\DeepSeek Harness'
$package = 'C:\DSH-Plugins\fxz729-dsh-paper-workbench-1.2.1.tgz'
$cli = Join-Path $desktop 'resources\runtime\cli\bin\dsh.cmd'
if (!(Test-Path -LiteralPath $package -PathType Leaf)) { throw '找不到插件安装包' }
& $cli plugin --profile desktop add ('file:' + $package.Replace('\','/')) --ignore-scripts
```

安装成功后正常启动 Desktop，在插件页确认工作台已启用。首次下载依赖需要网络。已缓存依赖时可在命令末尾加 `--offline`。首次使用若还没有普通工作区会话，点文献会直接进入专注阅读。打开一个普通会话后，右侧阅读栏即可承载文献。

![原版 DSH 安装本地包后的专注阅读界面](images/clean-reader.png)

从源码构建时，在项目根目录执行下列命令，安装包会输出到 `release` 目录。从 GitHub 下载源代码后请先解压，不要把 Source code.zip 作为插件包添加。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm run check:public
npm run pack:release
npm run smoke:install
```

## 更新宿主时

先用原版安装程序升级 Desktop，再使用对应版本的工作台。使用独立窗口的用户要从更新后的原版重新生成副本，旧副本不会自动更换内置运行时。新旧客户端共用文献与配置，不能同时启动。仅在版本和文件校验都匹配时才建议生成窗口版。第三方扩展另有版本限制，请查扩展作者的更新，不要批量放宽兼容性检查。

## 两分钟自检

- 新建一个测试专题，选一份不含隐私的 PDF。点击后确认正文、页数、放大与适宽可用。展开笔记工具，重新打开文献，检查是否沿用上次状态。
- 点击书签图标，试试命名、摘录和目录。目录来自 PDF 自带的章节信息，部分文件没有目录。
- 点**本篇对话**。分别切换两篇论文，确认会话列表随文献变化。没有配置模型时也能打开阅读界面。
- 点文献库的滑杆图标，核对数据目录和文献数量。打开翻译任务页时无需创建任务。
- 选择可选扩展时，先分别核对它们在 DSH 主界面的可用性。专家、记忆、PUA、聊天样式等扩展和它们的配置不随本包分发。

## 升级后有其他插件不兼容

若安装命令列出其他包名并报告 incompatible，先到插件页检查对应扩展的 DSH 版本范围。保留原数据与配置，优先升级到作者支持当前宿主的版本，必要时停用旧扩展。安装工具不会自动改写第三方兼容范围。请勿运行来源不明的批量强制放行命令。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| HTTP 404 或空白页 | 检查是否启用了两份文献插件、安装包位置是否还在、依赖安装是否完整。退出并重启，确认前后端为同一版。 |
| 阅读器未就绪 | 有未保存批注时保留窗口。等待加载，必要时导出墨迹草稿，再重试保存。 |
| 点击只出现专注阅读 | 原版宿主没有窗口接口时使用此模式。支持接口的客户端可以按住 Shift 点击窗口按钮进入专注阅读。 |
| 批注不可用 | 原生 PDF 批注依赖翻译引擎的 Python 环境。查看翻译端点及引擎说明。无需为普通阅读或摘录提交付费翻译。 |
| Zotero 连接失败 | 确认 Zotero 已启动、允许本机通信、端口正确。自定义端口需保存后才生效。 |
| 退回旧版 | 退出 DSH，保留新增数据和隐藏索引，换回此前保存的插件包和匹配的配置。独立窗口副本可直接停用，返回原程序。 |

[详细配置与费用](configuration.md) · [运行验证范围](release/verification.md)
