# <img src="lib/workbench.png" width="42" alt=""> DSH 文献工作台

**Paper Workbench** 是 fxz729 独立维护的 DeepSeek Harness 插件。导入 PDF、连接本机 Zotero、做批注和翻译，每篇文献都有自己的 AI 对话和阅读位置。

只需安装 `@fxz729/dsh-paper-workbench`。阅读、批注和手写可直接使用，无需模型或额外许可。老用户沿用原包名升级，文献与会话关联保持不变。历史独立墨迹文件保留，详见[批注与升级](docs/configuration.md#文献批注)。

**[下载 Windows 完整安装包](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.4.2/DSH-Paper-Workbench-1.4.2-Windows.zip)**　·　[通用插件包](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.4.2/fxz729-dsh-paper-workbench-1.4.2.tgz)　·　[发行说明与校验](https://github.com/fxz729/dsh-paper-workbench/releases/tag/v1.4.2)

[安装与升级](docs/install.md) · [Zotero 联动](docs/zotero.md) · [使用手册](docs/usage.md) · [模型与数据设置](docs/configuration.md) · [验证范围](docs/release/verification.md)

## 三步开始

1. 安装并启动一次 DeepSeek Harness Desktop。若已装 `@ggboy123/dsh-paper-reader`，先备份并按[迁移说明](docs/install.md)移除冲突插件。使用原工作台的用户直接升级。安装前从应用菜单完全退出 DSH。
2. Windows 用户将 ZIP 全部解压，双击 `Install.cmd`，核对目录后输入 `y` 并回车。其他支持的宿主可在插件页添加以下安装地址。

```text
https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.4.2/fxz729-dsh-paper-workbench-1.4.2.tgz
```

3. 启动 DSH，确认插件已启用，点击**文献工作台**。导入一份 PDF 即可阅读。从市场或插件包安装后，可在工作台设置中直接准备 PDF 引擎、配置独立窗口。

安装器使用 DSH 自带的桌面命令，首次安装通常需要联网获取依赖。完整包包含安装工具、插件、图文说明及可选窗口工具。模型、翻译服务、Zotero 与第三方插件按需配置。

![在真实 DSH 阅读窗口中查看示例 PDF，右侧打开当前论文的原生对话](docs/images/reading.png)

## 从插件市场安装后

无需额外下载 Windows ZIP 即可在兼容的 Windows 桌面版中配置以下功能。核对市场包名和版本至少为 1.4.2。

| 想做什么 | 在哪里设置 |
| --- | --- |
| 只阅读和对话 | 直接打开 PDF，选择「本篇对话」。聊天使用你在 DSH 里配置的模型。 |
| 高亮、手写或便笺 | 打开 PDF，展开「笔记工具」。批注保存在文献库，重开后继续编辑，原件保持不变。 |
| 把论文放在另一块显示器上 | 「工作台设置 → 独立窗口」，核对自动识别的原版或选中原版 `DeepSeek Harness.exe`，选择安装位置，点击「一键创建窗口版」。已有副本也可以直接重新配置。原版保留，启动副本后右击文献即可弹出。 |
| 保留原启动入口 | 「独立窗口 → 高级选项」可备份后就地启用。会修改原版应用归档，需要退出 DSH。请先看[备份与还原](desktop/README.md)。 |
| 分享带批注的 PDF | 先在「翻译与解析 → PDF 解析」准备本机导出引擎，再从「批注列表」导出副本。 |

[查看独立窗口安装向导、位置选择与还原步骤](desktop/README.md)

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
| 更新与核对 | 选择专题及书目字段，支持仅检查、以 Zotero 为准、以工作台为准和双向合并。写回前预览差异，需 Zotero 本机授权。后台可只补空字段。|
| 写作与回查 | 打开条目或附件，查看笔记、文字批注，复制条目链接、DOI 或 BibTeX。解除关联保留两端记录。 |

![本机 Zotero 的真实搜索页，演示条目取自独立测试库](docs/images/zotero.png)

## 阅读与伴读

| 按篇组织的原生对话 | 目录、书签与摘录 |
| --- | --- |
| ![在阅读窗口中展开已安装的专家插件](docs/images/experts.png) | ![带页码的摘录和 Markdown 复制](docs/images/excerpts.png) |

- DSH 原生输入、消息排版、权限、附件、模型和已安装插件。专家、记忆、PUA 等来自宿主配置。未安装某个扩展时不会出现对应功能。
- DSH 0.3 上的本篇对话可分别设置工具和上下文。新建会话默认只用当前文献检索。点对话栏的「本篇检索」可改为「只读选文」「自定义」或「跟随 DSH」。[如何区分记忆提炼与召回](docs/configuration.md#会话隔离)
- 连续阅读与单页翻页、适宽、页码、正文查找、阅读进度、章节定位、页内跳转与返回。PDF 没有内置目录时可使用书签或全文查找。
- 选区提问、划词翻译、公式辅助。支持原文、中文、双语、分屏视图，书签与摘录区分文献和视图。书签、摘录、偏好和最近阅读存放于本机客户端。
- 高亮、下划线、便笺、自由文字、画笔、荧光笔、矩形、椭圆、直线和箭头共用一栏。批注按文献和 PDF 版本保存，打开列表即可定位、修改和删除。

### 可选伙伴插件 · Prime Memory

需要让论文问答参与长期记忆时，打开 **工作台设置 → 会话隔离 → 下载与安装**，核对版本后在 DSH 插件页添加 `dsh-prime-memory`。工作台不捆绑安装，也不自动开启提炼。Prime Memory 0.32.0 的声明范围不含 DSH 0.3，请等待作者提供兼容版本。未安装时照常使用工作台和按篇对话。

[作者安装指南](https://github.com/drscrewdriver/dsh-prime-memory/blob/main/INSTALL.md) · [npm 下载页](https://www.npmjs.com/package/dsh-prime-memory) · [提炼与召回设置](docs/configuration.md#会话隔离)

![新会话的检索与记忆选项](docs/images/context-settings.png)

## 批量翻译与设置

| 先核对语言再入队 | 阅读与对话偏好 |
| --- | --- |
| ![批量翻译、语言筛选与后台队列](docs/images/translation.png) | ![工作台设置页](docs/images/preferences.png) |

默认只推荐尚无中文译本的英文原件。切换原文和目标语言可配置[七语翻译](docs/languages.md)。点击标题可连续滚动预览原文，也可输入页码跳转。支持忽略、恢复、重新翻译与多语言译本并存。

![摘要和书目设置](docs/images/enrichment.png)

- 在「摘要与书目」中选择摘要形式、长度和输出语言，加入关键词、样本与证据、术语、精读问题。文件名字段可以拖动或通过方向按钮排序。对已有文献可先检查，再选择需要补齐的部分，不改名。
- 在「阅读与对话」中切换主题色、工作区可见性与阅读偏好。DSH 0.3 的本篇对话可在首次发送前切换模式。历史模式停用时，可以保留旧记录并新建本篇对话。
- 在「数据与存储」选择空目录，完成[全库迁移与校验](docs/storage.md)。在「翻译与解析」的「PDF 解析」中可配置本地或云端 MinerU。云端转录会发送原文，普通阅读无需启用。

支持多个兼容端点、自动翻译、暂停后续任务、失败重试、摘要与命名计划。整篇翻译使用 BabelDOC。OCR、向量检索与重排按需配置。启用模型、外部服务或 Zotero 的自动识别及同步前，请确认数据去向与费用。正常阅读、查找和本地摘录无需配置付费服务。

## 在 DSH 中管理文献

`library_manage` 支持列出文献、建库、编辑备注、复制导入、读取与写入书目、预览和执行摘要或命名计划、设置自动化及查看任务。还提供 `list_papers`、`transcribe_pdf`、`search_paper`、`study_progress` 和 `study_update`。示例指令如下。

> 在“研究设计”下建一个“复现资料”子库，保存我的库备注。先列出准备导入的 PDF 和同名冲突，等我确认后再复制。
>
> 为当前文献整理已有摘要。需要调用生成服务或实际改名时，先给我看计划。

Zotero 的联动操作由界面发起。模型工具不会自动获得 Zotero 写入权限。

## 安装前请看

安装包名为 `@fxz729/dsh-paper-workbench`。实测环境为 Windows x64、DSH Desktop 0.2.2-rc.5 与 0.3.0-rc.1、Zotero 10.0.10。**原版 DSH 可直接使用应用内专注阅读**。真正的独立系统窗口需要宿主提供接口，兼容的 Windows 安装可以选择[另建窗口版副本](desktop/README.md)。基础安装不修改客户端。仅选择就地启用并确认后才会替换原版应用归档，升级或卸载前请先还原。DSH 更新后应从匹配的新客户端重新创建窗口副本。原版与副本使用同一个 desktop 配置，避免同时运行。

截图来自真实工作台界面与自编样本。Zotero 配图使用隔离的本机模拟接口，聊天页使用本地演示模型。专家菜单是旧版 DSH 加载第三方扩展的示例。显示效果随宿主版本、主题和扩展而变化。参考了 [Sioyek 的目录与位置跳转](https://github.com/ahrm/sioyek) 和 [Zotero 的笔记与引文流程](https://www.zotero.org/support/pdf_reader)。

[市场与自定义源](docs/marketplace.md) · [开发与构建](docs/development.md) · [变更记录](CHANGELOG.md) · [安全说明](SECURITY.md) · [第三方许可](THIRD_PARTY_NOTICES.md)

独立社区插件，基于 [GGboya/dsh-paper-reader](https://github.com/GGboya/dsh-paper-reader) 1.6.1 扩展。应用代码采用 [MIT 许可](LICENSE)，保留原作者版权声明。DSH、Zotero 及各第三方插件由各自项目维护。
