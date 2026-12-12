# 独立阅读窗口（Windows 可选）

原版 DSH 通过插件即可打开专注阅读。若需要把阅读窗拖到第二块屏幕，宿主必须允许工作台打开专用窗口。此目录的工具从你自己安装的匹配版本建立**非官方独立副本**。它不下载、不分发客户端，不修改原版安装目录，也不会把窗口接口注入其他程序。

## Windows 完整包

先运行 `Install.cmd`，成功后完全退出 DSH，再运行同一目录的 `Enable-Window.cmd`。程序会检查安装文件是否匹配，输入 `y` 才会生成副本。找不到 DSH 时可将原版目录拖到命令文件上。完成后从提示位置打开独立副本，保留原安装。

## 从源码使用

1. 先按[安装指南](../docs/install.md)启用工作台，并在原版 DSH 验证专注阅读。
2. 支持下表列出的 Windows x64 版本。不同安装包即使显示同版本也可能不匹配。工具遇到不匹配会停止，请继续使用专注阅读。
3. 保留目录内的 `create-preview.mjs` 与 `window-bridge.js`。准备约 1.5 GB 空间，保存文献后从应用菜单退出 DSH。在资源管理器中把原版安装文件夹拖到 `Create-Preview.cmd` 上。查看脚本后运行，只使用本机安装目录内的 Node。也可在此目录的 PowerShell 内执行下列命令，替换示例路径。

```powershell
node .\create-preview.mjs "C:\Program Files\DeepSeek Harness" --check
node .\create-preview.mjs "C:\Program Files\DeepSeek Harness"
```

4. 默认生成在 `%LOCALAPPDATA%\DSH Paper Window 1.2.1`。也可在安装目录参数之后指定尚不存在的目标目录。启动副本中的 `DeepSeek Harness.exe`。副本沿用当前用户的 DSH 配置和文献。不要同时打开两个宿主操作同一个配置。
5. 在文献库点击窗口图标，或在阅读设置中选择独立窗口。Shift 点击窗口图标仍然可用应用内专注阅读。

## 范围与维护

只在副本中增加特定工作台窗口的授权、关闭前保存和模型菜单的文档归属处理。新窗口禁用 Node 集成，使用上下文隔离与沙箱。不会切换系统的 dsh 链接关联。工具不复制卸载程序与调试日志。副本是本地自建版本，不能以原厂签名或更新兼容性对外承诺。日常升级用原版，升级后重新检查兼容性。不要绕过版本校验。

回退时完全退出副本，启动原安装目录中的程序。确认不再使用后可以移除自己新建的预览目录。文献目录与 DSH 配置应单独保留。

窗口扩展针对 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 设计。原有程序适用[上游 MIT 许可](LICENSE-DeepSeek.txt)。本工具不是 DeepSeek 官方发布。

## 客户端版本

检查的是原版 resources/app.asar，不是安装程序本身。版本更换时请在命令行指定一个新的输出目录，或将旧副本保留在其他位置。

| Windows x64 | 原始 app.asar 的 SHA-256 |
| --- | --- |
| 0.3.0-rc.1 | `a9d03513bcd6028132cb9e8061715a0ffb42267d027aff42a4a87f4d1b38ced1` |
| 0.2.2-rc.5 | `83056cd15d2bd3d42c076362dfb07d2c4b920d579f1c374680dd34bbf2a2877d` |
