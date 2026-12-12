# DSH 文献工作台

在 DeepSeek Harness 中管理文献、阅读 PDF，围绕每篇论文延续自己的对话。可以连接本机 Zotero，用它整理书目和识别 PDF。

**[下载 Windows 完整安装包](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.2.1/DSH-Paper-Workbench-1.2.1-Windows.zip)**　·　[通用插件包](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.2.1/fxz729-dsh-paper-workbench-1.2.1.tgz)　·　[发行说明与校验](https://github.com/fxz729/dsh-paper-workbench/releases/tag/v1.2.1)

[安装与升级](docs/install.md) · [Zotero 联动](docs/zotero.md) · [使用手册](docs/usage.md) · [模型与数据设置](docs/configuration.md) · [验证范围](docs/release/verification.md)

## 三步开始

1. 安装并启动一次 DeepSeek Harness Desktop，然后从应用菜单完全退出。已有文献请先备份。若安装了上游论文插件，先移除冲突插件，保留数据。
2. Windows 用户将 ZIP 全部解压，双击 `Install.cmd`，核对目录后输入 `y` 并回车。其他支持的宿主可在插件页添加以下安装地址。

```text
https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.2.1/fxz729-dsh-paper-workbench-1.2.1.tgz
```

3. 启动 DSH，确认插件已启用，点击**文献工作台**。导入一份 PDF 即可阅读。需要安装 PDF 批注和翻译环境时可运行 `Prepare-PDF.cmd`。独立系统窗口是可选功能，使用前阅读[窗口版条件](desktop/README.md)。

安装器使用 DSH 自带的桌面版命令，首次使用需要联网获取依赖。完整包包含安装工具、插件、图文说明及可选窗口工具。模型、翻译服务、Zotero、手写许可和第三方扩展使用你自己的配置。此项目与上述服务均独立。

![在真实 DSH 阅读窗口中查看示例 PDF，右侧打开当前论文的原生对话](docs/images/reading.png)

## 从一个问题开始

1. 在**文献工作台**新建专题，导入 PDF 或文件夹。已有 Zotero 文库时，点工具栏 **Z**，搜索题名、作者或 DOI，选中条目后预览导入。
2. 打开论文，在右侧直接阅读。点击**本篇对话**，或选中文字后选**发送到本篇对话**。不同论文的会话单独排列。同一篇可以保留多次讨论。
3. 对需要查证的句子点**摘录**。在书签图标中打开**目录**，搜索目标章节。按 `Alt + ←` 返回之前的阅读位置，按 `Alt + →` 再次前进。
4. 准备写作时，复制带文献名、版本和页码的 Markdown 摘录。已关联 Zotero 的条目还可以查看批注、复制 DOI 和 BibTeX，或回到 Zotero 查看原件。

## 文献库

![独立阅读窗口中的嵌套专题、最近阅读、收藏和语言标识](docs/images/library.png)

- 管理嵌套专题、备注和摘要，搜索、收藏、浏览最近打开的论文。在专题和文献行的更多菜单里管理名称、查看路径和设置自动任务。
- 复制导入，保留来源。遇到同名、文件变化和版本冲突时先核对。通过工作台重命名可保留文献 ID 与历史关联。
- 阅读器支持右栏、应用内专注阅读，以及兼容客户端上的系统独立窗口。主界面的普通对话仍然保存在原工作区。
- 可调字号、行距、默认打开方式、对话区域比例与分屏联动。笔记工具首次收起，之后记住最后一次选择。

## Zotero 与工作台

| 任务 | 入口与结果 |
| --- | --- |
| 连接个人文库 | 自动检测本机端口，也可指定 localhost 地址。显示桌面版本、连接状态和当前导入目标。 |
| 从 Zotero 导入 | 分类、关键词与标签检索。预览选中条目，一条多附件时可在详情里选定 PDF。复制原件及书目信息，使用文件指纹去重。 |
| 把 PDF 送给 Zotero | 默认走 Zotero Connector 的独立 PDF 导入，识别由 Zotero 决定。也可选择书目与附件、仅书目，或定位原文件后手动拖放。 |
| 更新与核对 | 已关联条目可手动核对两边文件并刷新书目缓存。可选只读定时同步。文件不一致时保留两边副本，已编辑的本地摘要受保护。 |
| 写作与回查 | 打开条目或附件，查看笔记、文字批注，复制条目链接、DOI 或 BibTeX。解除关联保留两端记录。 |

![本机 Zotero 的真实搜索页，演示条目取自独立测试库](docs/images/zotero.png)

## 阅读与伴读

| 按篇组织的原生对话 | 目录、书签与摘录 |
| --- | --- |
| ![在阅读窗口中展开已安装的专家插件](docs/images/experts.png) | ![带页码的摘录和 Markdown 复制](docs/images/excerpts.png) |

- DSH 原生输入、消息排版、权限、附件、模型和已安装插件。专家、记忆、PUA 等来自宿主配置。未安装某个扩展时不会出现对应功能。
- 连续阅读与单页翻页、适宽、页码、正文查找、阅读进度、章节定位、页内跳转与返回。PDF 没有内置目录时可使用书签或全文查找。
- 选区提问、划词翻译、公式辅助。支持原文、中文、双语、分屏视图，书签与摘录区分文献和视图。书签、摘录、偏好和最近阅读存放于本机客户端。
- 可选原生 PDF 批注与手写墨迹。原生批注需要 Python 组件，首次写入前会备份 PDF。手写墨迹单独保存，使用 tldraw 5.6.0，需用户自行取得生产许可。

## 批量翻译与设置

| 先核对语言再入队 | 阅读与对话偏好 |
| --- | --- |
| ![批量翻译、语言筛选与后台队列](docs/images/translation.png) | ![工作台设置页](docs/images/preferences.png) |

批量页分开加载队列和文献。**待翻译**只列出符合条件的英文原件，排除已识别的中文原文、已有译本、已排队和不能判断语言的文件。待确认记录可逐条、按搜索结果或全部移除，支持恢复。移除提醒不会删除 PDF。

支持多个兼容端点、自动翻译、暂停后续任务、失败重试、摘要与命名计划。整篇翻译使用 BabelDOC。OCR、向量检索与重排按需配置。启用模型、外部服务或 Zotero 的自动识别及同步前，请确认数据去向与费用。正常阅读、查找和本地摘录无需配置付费服务。

## 在 DSH 中管理文献

`library_manage` 支持列出文献、建库、编辑备注、复制导入、读取与写入书目、预览和执行摘要或命名计划、设置自动化及查看任务。还提供 `list_papers`、`transcribe_pdf`、`search_paper`、`study_progress` 和 `study_update`。示例指令如下。

> 在“研究设计”下建一个“复现资料”子库，保存我的库备注。先列出准备导入的 PDF 和同名冲突，等我确认后再复制。
>
> 为当前文献整理已有摘要。需要调用生成服务或实际改名时，先给我看计划。

Zotero 的联动操作由界面发起。模型工具不会自动获得 Zotero 写入权限。

## 安装前请看

安装包名为 `@fxz729/dsh-paper-workbench`。实测环境为 Windows x64、DSH Desktop 0.2.2-rc.5 与 0.3.0-rc.1、Zotero 10.0.10。**原版 DSH 可直接使用应用内专注阅读**。真正的独立系统窗口需要宿主提供接口，兼容的 Windows 安装可以选择[另建窗口版副本](desktop/README.md)。普通插件不会改写客户端。DSH 更新后应从匹配的新客户端重新创建窗口副本。原版与副本使用同一个 desktop 配置，避免同时运行。

截图使用运行中的 DSH、插件与专门编写的样本文献。会话界面为本地演示，未向模型发送消息。显示效果随宿主主题、插件及窗口大小变化。参考了 [Sioyek 的目录与位置跳转](https://github.com/ahrm/sioyek) 和 [Zotero 的笔记与引文流程](https://www.zotero.org/support/pdf_reader)。

[开发与构建](docs/development.md) · [变更记录](CHANGELOG.md) · [安全说明](SECURITY.md) · [第三方许可](THIRD_PARTY_NOTICES.md)

独立社区插件，基于 [GGboya/dsh-paper-reader](https://github.com/GGboya/dsh-paper-reader) 1.6.1 扩展。应用代码采用 [MIT 许可](LICENSE)，保留原作者版权声明。DSH、Zotero 及各第三方插件由各自项目维护。
