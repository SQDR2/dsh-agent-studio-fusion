# DSH Agent Studio With Fusion

[English](README.en.md) · [安装与升级](INSTALL.zh.md) · [进阶指南](docs/GUIDE.zh.md)

**在 DeepSeek Harness 里，让一个模型写代码，另一个模型审查。你只用一个聊天窗口。**

比如你想修一个偶发的 Bug，直接说：

> 用户连续点两次「保存」会创建两条记录。请修好它，补一个回归测试，告诉我测试结果。

Fusion 会把实现交给 **Sidekick**，由 **Lead** 对照你的要求审查改动。DSH 在你的项目里运行验收命令。发现遗漏，Lead 可以把问题交回去修改，你不用在两个对话间复制代码和报错。

## 怎么用？

1. **安装**：在 DSH Studio 打开 **插件 → 添加插件**，填入 `@sqdr2/dsh-agent-studio-fusion`，安装后重启应用。Web 版见下方命令。
2. **配对**：打开左侧 **Fusion → 新增组合**，起名「日常开发」。从已连接的模型中选一个擅长分析的做 Lead，另一个擅长写代码的做 Sidekick，点击 **保存组合**。
3. **开始聊天**：在模型菜单选 **Fusion · 日常开发**，像往常一样提需求。看到实施计划或权限请求时，确认范围再执行。

想看谁改了什么，打开会话右上角的 **协作**。中途停下了，在原对话说「继续」或补充新要求即可。

**Web 版安装**（Node.js 24+，请先核对 [DSH 版本](INSTALL.zh.md)）：

```sh
dsh plugin --profile web add @sqdr2/dsh-agent-studio-fusion
```

## 什么时候值得用？

修 Bug、重构、补测试，尤其是你想让另一个模型检查结果时。只问一句代码是什么意思，用单模型通常更快。两个模型都使用你自己的账号，**不保证更省钱**。

[接入 Antigravity 或 ACP](docs/GUIDE.zh.md#三条线路) · [更新日志](CHANGELOG.md) · [AI 选型参考](llms.txt) · [许可与致谢](docs/GUIDE.zh.md#许可)
