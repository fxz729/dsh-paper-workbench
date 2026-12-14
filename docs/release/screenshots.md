# 文档截图规范

本目录中的 PNG 来自 `npm run test:browser` 的独立演示环境。演示直接加载仓库生产组件和页面、实际 Host 路由及本地文献 runtime/service，使用自产样例 PDF 与虚构记录。宿主会话控制器和模型响应使用测试替身，所有外部网络请求被拦截。

截图用于展示文献树、右键操作、PDF 阅读、摘要与库备注、批量翻译界面。图中的文献、摘要与示例会话内容不取自用户资料库，也不作为真实模型输出或完整 DSH Desktop 验收证据。

市场精选八张实际界面。桌面截图采用独立测试配置，Zotero 使用隔离模拟接口。

## 翻译与对照

运行 `node tests/translation-gallery.cjs`，在 `artifacts/gallery` 生成两张实机截图。脚本在临时文献库中用自编的英文和中文内容生成 PDF，通过实际阅读器和批量翻译预览加载，并检查两栏联动。浏览器禁用外部请求，不调用付费服务。可用 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 指定 Chromium 路径。
