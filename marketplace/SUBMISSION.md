# 发版与市场同步

GitHub Actions 在本仓库发布正式 Release 时运行 [publish-npm.yml](../.github/workflows/publish-npm.yml)。使用 npm Trusted Publisher 与 GitHub OIDC。不要把本地 npm 令牌或个人的 GitHub 凭据写入仓库。

## 发布前

1. 在 main 更新包版本、锁文件、文档里的下载链接和安装包版本。运行 [开发指南](../docs/development.md) 中的检查，提交源码、构建输出和文档。
2. 在干净的发布提交运行 `npm run pack:release`，再用 `npm run smoke:install` 做空目录安装，运行 `python scripts/package-windows.py`。记录当前提交，使用 `node scripts/make-market-index.mjs <提交>` 生成对应的索引。
3. 将 `vX.Y.Z` 指向已检查的提交。先在 GitHub 创建草稿，附加同一版本的 TGZ、Windows ZIP、清单、索引和校验文件。TGZ 必须命名为 `fxz729-dsh-paper-workbench-X.Y.Z.tgz`。检查完整后再发布为最新正式版。来自其他 Actions 的发布需使用能触发 release 事件的身份，或在 main 手动运行本工作流。

## 发布后

- 工作流检查最新正式版、提交归属、版本号、安装包文件内容和隔离安装，随后发布原始 TGZ。已在 npm 发布的版本不会重复发布，必须通过完整性检查。注册表确认后更新 main 下的工作台索引。旧版本和预发布不更新 latest。
- 失败时先看 Actions 的日志。修复账户、网络或权限问题后，从 main 的 Run workflow 输入原标签重跑。若 npm 已有同版本但内容不同，停止并调查，不能直接覆盖。没有 Actions 的环境可在本地校验后以双重验证执行 `npm publish ./release/<文件名>.tgz --access public --ignore-scripts`，核对 registry 的 dist.integrity 后再提交索引。
- npm 的自动同步依赖各市场接受包名作为长期来源。已锁定提交的市场仍需维护者同意切换。市场审核、网页缓存、评分及下载数字由站方控制。

| 目录 | 更新方式 |
| --- | --- |
| [Awesome DSH](https://awesome-dsh-plugin.com/zh/p/fxz729/dsh-paper-workbench/) | 仓库与 npm 包互相关联。仅在条目描述或来源变化时按贡献指南提交 YAML。 |
| [开放插件市场](https://dshopen.org/zh/plugins/@fxz729/dsh-paper-workbench/) | 未固定版本的 npm 来源可跟随 latest。固定来源需在[原申请](https://github.com/polang233/dsh-plugin-index/issues/1081)回复。 |
| [DSH Market](https://dsh.market/?plugin=fxz729%2Fdsh-paper-workbench) | [安装命令修正](https://github.com/2BingLing/dsh-market/issues/513)使用带作用域的包名，等待市场抓取。 |
| [DSH Find](https://dshfind.com/zh/plugins/fxz729/dsh-paper-workbench) | 由站点读取公开仓库、包信息和 Release。 |
| [DSH Sea](https://dshsea.com/r/fxz729/dsh-paper-workbench) | 项目目录按仓库收录，认领说明由站方合并。 |
| [Harness Hub](https://dpharness.com/plugin/fxz729/dsh-paper-workbench) | 站点定期采集，可[请求修正](https://dpharness.com/correction)。 |
| [整点 AI](https://www.zhengdianxue.com/plugin/fxz729-dsh-paper-workbench) | 由站方维护索引。安装前核对包名和版本。 |

根目录的 screenshots.json 列出八张市场展示图。其余插图在使用手册和离线安装包中。
