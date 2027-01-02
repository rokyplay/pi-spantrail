# Spantrail for Pi

上下文快满时，Pi 可以用当前模型把已完成的工作压成摘要，保留手头任务的细节。原始对话仍在会话里。

## 安装与使用

```sh
pi install npm:pi-spantrail
```

重启 Pi，照常聊天就行。想马上压缩，输入 `/dcp:compress`，也可以直接说想压缩什么：

```text
/dcp:compress 把排查过程压成摘要，保留最终修复方案的原文。
```

输入 `/dcp:help` 查看全部命令。

[English](README.md)

## 许可

[AGPL-3.0-or-later](LICENSE) · 基于 [Pi Vault DCP](NOTICE)（[MIT](LICENSE.pi-dcp)）。
