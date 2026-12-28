# 安装与升级 · 1.4.5

[返回首页](../README.md) · [功能与费用](configuration.md) · [数据迁移](storage.md) · [独立窗口](../desktop/README.md)

**Windows x64 用户推荐下载 [1.4.5 完整安装包](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.4.5/DSH-Paper-Workbench-1.4.5-Windows.zip)。** 已安装 DeepSeek Harness Desktop 的用户通常只需解压、运行一次安装程序，再导入 PDF。无需安装 Git、单独的 Node.js 或编译客户端。

## 先选要用的功能

| 我要做什么 | 需要准备什么 |
| --- | --- |
| 建专题、阅读、查找、书签、复制选文、摘录、专注阅读 | 安装工作台即可。文字选取和查找需要 PDF 自带可用文本层。 |
| 每篇文献单独聊天，选中原文向模型提问 | 先在 DSH 普通会话验证自己的模型。建议使用 DSH Desktop 0.3.0-rc.2 以便设置会话隔离。 |
| 高亮、便笺、画笔和图形 | 展开笔记工具即可使用。批注保存在库中，重开继续。 |
| 导出带批注的 PDF 副本 | 从「翻译与解析 → PDF 解析」准备导出引擎。 |
| 整篇翻译 | 准备 PDF 引擎并配置翻译服务。选段翻译、摘要和书目生成也使用模型端点。 |
| 用另一块显示器阅读 | 兼容的 Windows 原版可从「工作台设置 → 独立窗口」创建[独立副本或就地启用](../desktop/README.md)。 |
| 从 Zotero 导入、写入和同步 | 另装 Zotero 桌面版，在其高级设置中允许本机通信。见 [Zotero 联动](zotero.md)。 |
| 使用 Prime Memory 等扩展 | 按需单独安装兼容的扩展。见 [会话隔离和记忆](configuration.md#会话隔离)。 |

**客户端升级后**　普通阅读、专注阅读、批注和翻译无需改动客户端。插件声明支持0.4.0-rc.1 和从 0.3.0-rc.1 开始的 0.3 系列，具体功能取决于宿主接口。新构建若暂不支持独立窗口，可在原版继续使用专注阅读。请勿用旧窗口版覆盖新版。升级后打开「工作台设置 → 独立窗口」，从新版原版重新创建副本。

插件使用宿主内置的 Node.js 24.9 或更高版本。Windows 窗口工具支持四种经过文件校验的原版构建，分别为 0.4.0-rc.1、0.3.0-rc.2、0.3.0-rc.1 和 0.2.2-rc.5。后续 0.3.0 RC 和 0.3 系列稳定版可在通过接口检查后试用独立副本，详见[兼容性检查](../desktop/README.md#兼容性检查)。旧客户端的功能取决于其提供的接口，特别是对话模式和会话隔离。该 ZIP 包含插件、Windows 配套工具和图文指南。DSH 客户端、模型额度、第三方插件和可选 Python 环境均需另行准备。

## Windows 首次安装

1. 启动一次 **DeepSeek Harness Desktop**，等主界面加载完。若已经安装上游 `@ggboy123/dsh-paper-reader`，先备份数据，移除这个冲突插件，保留文献与配置。安装器会检查桌面配置中的依赖，单纯停用上游插件仍可能被拦截。
2. 在 **应用 → 退出** 中完全退出客户端及独立窗口副本。窗口右上角的关闭按钮可能只会把应用收进托盘。
3. 将 [Windows ZIP](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.4.5/DSH-Paper-Workbench-1.4.5-Windows.zip) **全部解压**到短路径，打开解压后的文件夹。应能同时看到 `Install.cmd`、`tools`、`release-manifest.json` 和 `.tgz`。保留文件相对位置，里面的 `.tgz` 无需解压。
4. 双击 **Install.cmd**。核对显示的 DSH 安装目录、桌面配置目录和工作台版本。输入 `y`，按回车。找不到客户端时，在资源管理器中将包含 `DeepSeek Harness.exe` 和 `resources` 的**原版安装文件夹**拖到 `Install.cmd` 上。不要拖安装程序或桌面快捷方式。
5. 等待出现“安装完成”。首次安装通常需要联网下载 npm 依赖。工具用 DSH 自带的桌面命令安装，校验安装包、插件版本、文件清单及主要依赖位置。安装包会保存在 DSH 主目录的 `packages/paper-workbench` 中，请保留这份文件。
6. 打开 DSH，在 **插件 → 已安装** 确认文献工作台已启用。点左侧 **文献工作台**，新建专题并导入一份可公开的 PDF。

首次没有普通工作区会话时，文献可能直接打开为专注阅读。先打开一个普通会话，再从文献库点击文献，即可使用右侧阅读栏。可在 **工作台设置 → 阅读与对话 → 点击左侧文献时** 修改默认打开方式。

![原版 DSH 中的专注阅读界面](images/clean-reader.png)

## 按需准备其他组件

### 导出带批注 PDF 和整篇翻译

**日常阅读与标注可以跳过本节。** 在 Windows 桌面版打开「工作台设置 → 翻译与解析 → PDF 解析」，点击「检查并准备引擎」。完成后可从批注列表导出带标记的副本。普通批注无需安装 Python 或申请许可。

如果使用 ZIP 包中的独立工具，可按下方操作。

1. 先打开一次文献工作台，在 **设置 → 数据与存储** 记录当前文献目录。然后完全退出 DSH。
2. 双击同一解压目录中的 **Prepare-PDF.cmd**。显示的目录正确时按回车，核对引擎位置后输入 `y` 确认。通过工作台迁移过文献库时，工具会读取迁移记录并沿用原引擎位置。手动配置过 `dataDir` 的用户按提示输入最初配置的目录。
3. 工具按需联网获取 uv、Python、BabelDOC 及依赖，完成后检查 PyMuPDF 能否加载。首次下载可能耗时数分钟。此步骤不会提交文献到模型或创建翻译任务。
4. 重新打开 DSH，在测试 PDF 上加一行高亮，然后在批注列表中导出副本。原 PDF 未被改写。

只需阅读时可跳过整个步骤。整篇翻译也可在首次执行时按需安装引擎。配置模型请进入 **工作台设置 → 翻译与解析**，另见 [语言与译本](languages.md) 及 [服务配置](configuration.md)。DSH 聊天模型与工作台服务端点分别配置。端点测试和模型任务可能计费，先用短文档核对效果，再考虑自动处理。

### 独立系统窗口

从市场安装后直接打开「工作台设置 → 独立窗口」。已启用独立窗口时仍可更改安装位置。先检查原版来源，或点「选择客户端」指定原版 DeepSeek Harness.exe，再用「选择文件夹」指定安装位置，点「一键创建窗口版」。旧副本和文献库保留。若选择高级选项中的就地启用，务必在升级 DSH 或卸载插件前先按[还原步骤](../desktop/README.md)恢复原版。

使用 ZIP 工具时，完全退出 DSH，双击 **Enable-Window.cmd**。确认输出目录后输入 `y`。完成后从提示位置启动新副本中的 `DeepSeek Harness.exe`，右击文献，选择 **在独立窗口打开**。普通 DSH 仍可应用内专注阅读。具体支持范围和回退方法见 [窗口版说明](../desktop/README.md)。

## 其他安装方式

选择一种方式即可。完整 ZIP 中的可选工具与同版本插件配套，单独安装插件也可另外下载该 ZIP 使用工具。

### 从 npm 安装

打开 DSH 的「插件 → 添加插件」，若支持 npm 包名，请输入 `@fxz729/dsh-paper-workbench`，核对版本后启用。需要固定版本时使用 `@fxz729/dsh-paper-workbench@1.4.5`。在普通项目目录运行 npm install 只会把依赖装进那个项目。

### 插件页

打开 DSH **插件 → 添加插件**，在接受包地址的入口粘贴以下发行链接，确认包名为 `@fxz729/dsh-paper-workbench`，安装并启用。

```text
https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.4.5/fxz729-dsh-paper-workbench-1.4.5.tgz
```

也可下载 [1.4.5 通用插件包](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.4.5/fxz729-dsh-paper-workbench-1.4.5.tgz)，存放在长期保留的目录。支持选择本地包的版本可直接选取该文件，接受包说明符的版本可以填写 `file:C:/DSH-Plugins/fxz729-dsh-paper-workbench-1.4.5.tgz`。完成后从应用菜单退出并重新打开 DSH。若当前插件页不接受此类型的地址，可改用 Windows 安装器或桌面命令。

### Windows 桌面命令

仅在需要手动安装时使用。先初始化 Desktop 并完全退出，再打开 PowerShell，替换下面的程序和插件路径。普通 Web CLI 和 Desktop 使用各自的配置，桌面版需调用安装目录里的 `dsh.cmd`。

```powershell
$desktop = 'C:\Program Files\DeepSeek Harness'
$package = 'C:\DSH-Plugins\fxz729-dsh-paper-workbench-1.4.5.tgz'
$cli = Join-Path $desktop 'resources\runtime\cli\bin\dsh.cmd'
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { throw '找不到 DSH Desktop 的命令文件' }
if (!(Test-Path -LiteralPath $package -PathType Leaf)) { throw '找不到插件安装包' }
& $cli plugin --profile desktop add ('file:' + $package.Replace('\','/')) --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw '安装未完成，请检查上方的错误信息' }
```

### 从源码构建

开发者可在项目根目录使用下列命令。构建后的插件位于 `release`。GitHub 的 **Source code.zip** 用于开发，直接安装请选择发行页的插件包或 Windows 完整包。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm run check:public
npm run pack:release
npm run smoke:install
```

## 升级与恢复

- **升级工作台**　等待活动任务结束，保存批注并关闭阅读窗口。备份完整文献目录，包含隐藏索引、旁文件与回收站。另行保留 DSH 配置和会话，聊天正文由 DSH 保存。完全退出 DSH，解压新版 ZIP 到新文件夹，运行新版 `Install.cmd`。文献目录变更请使用 [迁移并切换](storage.md)。
- **从早期版本升级**　部分 1.0.0 安装把翻译端点保存在 `DSH_HOME` 下的 `.dsh-paper-reader/translate.json`。新版默认读取当前文献目录里的 `.dsh-paper-reader/translate.json`。若升级后显示未配置，请保留旧文件，在 **工作台设置 → 翻译与解析** 中核对模型和地址，按需重新填写密钥。请勿把包含密钥的配置文件贴到问题反馈中。
- **升级 DSH**　如用过就地启用，先还原原版。再使用原版安装程序。确认新版支持工作台及其他已启用的插件，再用更新后的原版重新校验并生成窗口副本。旧副本仍带旧版运行时，避免让两个宿主同时访问同一配置。
- **返回原版**　完全退出独立窗口副本，启动原安装目录里的 DSH。若还需恢复旧版插件，先保留当前数据和配置，再核对旧版插件与数据格式是否兼容。不要直接覆盖新库。
- **下载校验**　从 [发行页](https://github.com/fxz729/dsh-paper-workbench/releases/tag/v1.4.5) 获取 `SHA256SUMS`。需要手动校验时，在下载目录的 PowerShell 中运行 `Get-FileHash -Algorithm SHA256 -LiteralPath '.\DSH-Paper-Workbench-1.4.5-Windows.zip'`，与清单中同名文件的哈希逐字比对。

## 卸载工作台

1. 保存笔记、等候后台任务结束。备份完整文献库和 DSH 配置与会话。
2. 用副本时，退出副本后启动原版。用就地启用时，先在「工作台设置 → 独立窗口 → 高级选项」检查并还原。没有做过这两项操作可以直接进入下一步。
3. 在 DSH 插件页找到 `@fxz729/dsh-paper-workbench`，停用或移除，按提示重启。保留自己的数据、聊天、Python 环境和备份。Prime Memory 是独立插件，不随工作台移除。
4. 如果已先卸载插件，用独立保存的 `Restore-Window.cmd` 还原。具体路径及版本不匹配时的处理见[窗口版说明](../desktop/README.md)。

## 自检与常见问题

在两篇测试论文间切换，核对各自的页码、摘录和本篇对话。双栏 PDF 可拖选三行后点 **复制**，检查是否混入相邻栏。只测试阅读时无需向模型发送消息。

| 现象 | 建议操作 |
| --- | --- |
| 找不到桌面配置或提示先打开 Desktop | 启动原版并等主界面出现，再从应用菜单彻底退出。确认安装工具与启动 DSH 的账户和 `DSH_HOME` 一致。 |
| 安装命令失败、缺少依赖 | 查看命令窗口中最早的错误，检查网络、磁盘、目录权限和 npm 服务。恢复后重新运行安装器。若单位策略限制脚本，使用获准的插件页安装方式。 |
| 其他扩展提示 incompatible | 查清报错包名，更新到作者支持当前 DSH 的版本，或停用暂时不兼容的扩展。安装器不会自动放宽兼容检查。 |
| 未注册、HTTP 404 或阅读空白 | 核对桌面插件版本和启用状态，排除上游插件冲突。保留数据，完整退出并重开。若仍复现，使用同版完整包检查和重装。 |
| 阅读器未就绪或有未保存笔记 | 保留窗口，等待加载。若出现恢复草稿提示，先导出草稿再处理冲突。 |
| 点击独立窗口仍出现专注阅读 | 确认打开的是工具生成目录中的程序。普通桌面快捷方式通常仍指向原版。 |
| 本篇对话无法发送 | 先验证普通 DSH 对话可用。若原来的模式扩展已停用，在本篇对话用可用模式新建会话，保留原来的历史。 |
| 旧版独立墨迹没有显示 | 历史画布已退役，保留旧文件和可用的旧版环境以便回查。[新版保存方式](configuration.md#文献批注) |

[详细配置与费用](configuration.md) · [运行验证范围](release/verification.md)
