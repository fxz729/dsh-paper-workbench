# 获取 DSH 文献工作台

认准作者 **fxz729**、仓库 [dsh-paper-workbench](https://github.com/fxz729/dsh-paper-workbench) 和包名 `@fxz729/dsh-paper-workbench`。本项目独立发布，无需安装原作或 Prime Memory。

| 渠道 | 适用情况 |
| --- | --- |
| [npm 正式版](https://www.npmjs.com/package/@fxz729/dsh-paper-workbench) | 在 DSH 的 npm 安装入口使用完整的带作用域包名。以 latest 标签为准 |
| [Windows 1.4.3 完整包](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.4.3/DSH-Paper-Workbench-1.4.3-Windows.zip) | 含插件、安装工具、PDF 环境准备工具、可选窗口工具和图文指南 |
| [通用插件包](https://github.com/fxz729/dsh-paper-workbench/releases/download/v1.4.3/fxz729-dsh-paper-workbench-1.4.3.tgz) | 可在支持 HTTPS 包地址的 DSH 客户端中安装 |
| [最新版与校验文件](https://github.com/fxz729/dsh-paper-workbench/releases/latest) | 查询最新版及 SHA256SUMS |
| [社区目录](https://awesome-dsh-plugin.com/p/fxz729/dsh-paper-workbench/) | 浏览介绍和截图。社区审核、镜像和客户端缓存可能暂时指向旧版本 |

## DSH 自定义插件源

如你的客户端支持自定义索引，在「插件 → 发现 → 索引源」中添加下面的地址并刷新。部分版本需要先启用 Custom plugin indexes。索引直接指向本仓库带有构建产物的固定 Git 提交。使用 Git 安装需能访问 GitHub 和依赖仓库。

```text
https://raw.githubusercontent.com/fxz729/dsh-paper-workbench/main/marketplace/index.json
```

核对安装预览中的包名、作者及版本。已有工作台的用户按[安装与升级](install.md)更新同一包即可。请勿把相同名称的其他插件装到同一个 profile。遇到社区索引版本落后时，优先使用 GitHub 最新正式版。
