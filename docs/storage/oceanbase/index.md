---
title: "OceanBase 生态架构解析"
order: 6
---

## 为什么放在一起

这一组文章都来自 [github.com/oceanbase](https://github.com/oceanbase) 这个组织下的项目。它们共用同一套存储内核与工程假设，分开看容易重复造概念，放在一起才能看出"共享存储 + LSM + 多模索引"这套底座是怎么被复用到不同产品形态上的。

## 收录范围

- **OceanSeek**：OceanBase AI 数据库的开源发行版（Apache-2.0，2026-11 开源），共享存储形态的完整实现，是这组文章的源码主线索。
- **OceanBase 内核**：Paxos / 日志流 / Tablet / 元数据自举这些机制的上游设计，OceanSeek 全部继承。
- **seekdb**：同一组织下面向 AI 检索场景的数据库产品，架构图与组件关系。

## 阅读顺序建议

先读 OceanSeek 那篇源码解析建立整体数据流，再回头读 OceanBase 的共识与存储笔记补齐"为什么这么设计"，最后看 seekdb 的组件图对照它在同一底座上做了什么取舍。

## 文章

- [OceanSeek 架构深度解析：AI 时代的存储，到底该优化什么](./01-oceanseek-architecture.md)
- [OceanBase 架构图文档](./02-oceanbase-architecture.md)
- [OceanBase 分布式共识与存储架构深度笔记](./03-oceanbase-paxos-log-stream-tablet.md)
- [SeekDB Architecture](./04-seekdb-architecture.md)
