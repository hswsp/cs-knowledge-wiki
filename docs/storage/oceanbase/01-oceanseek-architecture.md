---
title: "OceanSeek 架构深度解析：AI 时代的存储，到底该优化什么"
order: 1
description: "从 oceanbase/oceanseek 源码出发，拆解共享存储下的写放大/读放大/元数据放大如何被重新分配：单写者 + link、10 种列编码、三级缓存、向量与倒排索引复用同一套 SSTable。"
---

# OceanSeek 架构深度解析：AI 时代的存储，到底该优化什么

2026 年 11 月 24 日，OceanBase 在 AI 数据大会上开源了 OceanSeek——AI 数据库 OceanBase 的开源发行版，Apache-2.0。发布会通稿讲的是"湖库一体、多模融合、Agent 友好、开源开放"；这些词本身没法验证。但代码可以。

> **代码基线**：`oceanbase/oceanseek` `master@5584380`（提交时间 2026-11-30），`OB_BUILD_VERSION = "4.6.3.1"`（[CMakeLists.txt:6](https://github.com/oceanbase/oceanseek/blob/master/CMakeLists.txt)）。本文所有 `file:line` 引用均指该提交。

---

## 0. 先把结论摊开

AI 时代的存储优化，经常被简化成一句话："数据放到对象存储，算力按需扩"。这句话是对的，但它只是**成本项**的一半；另一半是这套架构到底把多少字节搬来搬去。

拆开看，任何存储在 AI 负载下面临三种放大：

| 放大类型 | 传统做法 | AI 时代的变形 |
|---|---|---|
| 写放大 | LSM 多层合并 × 副本数 | Agent 高频写小对象、模型批量灌向量，合并次数翻倍 |
| 读放大 | 块大小 ÷ 实际需要的字节数 | 点查捏着几 KB，却要读 2MB 宏块；混合搜索要读向量码 + 倒排 + 标量 |
| 元数据放大 | 每张表/每个分片一份元数据 | 百万级 Agent，如果一人一表，元数据先爆炸 |

OceanSeek 在源码里给出的答案，可以归纳成四句话，后面每一节都对应其中一句：

1. **把写放大从"副本数"里摘出来**：共享区只有唯一写者（SSWriter 租约），一次合并产物被所有副本 link，而不是每个副本各合并一次。
2. **把读放大的基数压到最小**：宏块 2MB 定 IO 单位，微块把编码做在块内，10 种列编码按列贪心选最优；再加三级缓存，让"只读 4KB"不必付 2MB 的代价。
3. **让索引和数据共用一套存储**：向量索引、倒排索引、JSON 索引都落成 SSTable，因此天然共享同一份宏块格式、缓存、快照和 GC。这是它跟"数据库 + 独立向量库"最本质的区别。
4. **把"共享不可变 / 隔离可变"做到底**：多副本共享 major、Fork 共享基线、百万 Agent 共享一张物理表（逻辑表），三个看起来无关的功能，是同一个思想。

下面按数据流顺序拆。

---

## 1. 先定位：这个仓库到底是什么

判断一个开源发行版"是不是真的换了一套存储形态"，最短的路径是看编译开关，而不是看 README。

```cmake
# cmake/Env.cmake:53-54
ob_define(OB_BUILD_SHARED_STORAGE ON)
ob_define(OB_BUILD_SHARED_LOG_SERVICE ON)
```

两行都是 `ON`，而且注释写得很直白：**"共享存储与共享日志服务同时用于开源和商业构建"**。也就是说，共享存储不是可选插件，是默认构建形态。

再看发布构建脚本关掉了什么：

```bash
# build.sh:156（发布构建）
-DOB_BUILD_DISABLE_ORACLE_MODE=ON -DOB_BUILD_DISABLE_SN=ON \
-DOB_BUILD_DISABLE_DUPLICATE_TABLE=ON
```

其中 `OB_BUILD_DISABLE_SN` 不是个软开关，它在代码里直接改行为：

```cpp
// src/observer/ob_server.cpp:234-238
#ifdef OB_BUILD_DISABLE_SN
  if (NORMAL_MODE == gctx_.startup_mode_) {
    ret = OB_NOT_SUPPORTED;
    LOG_ERROR("share nothing deployment not supported", K(ret));
  }
#endif
```

也就是说，**这个发行版编译出来的二进制拒绝以 Shared-Nothing 形态启动**；顺带也拒绝了 L 副本与 R 副本（`src/share/ob_share_util.cpp:801`、`:815`）。所以"OceanSeek 是共享存储发行版"这句话不是宣传口径，而是编译期就锁死的形态。

这与官方文档《与 OceanBase AI 数据库的差异》的对照表一致：绝大多数能力"支持"，少数高级特性（例如高级执行计划管理 SPM）标注"不支持"。

规模上，这个仓库不小：`git ls-files` 计 18,447 个文件，其中 `src/` 下 12,435 个 C++ 头/源文件，`src/storage/` 独占 3,198 个。

> ⚠️ **别被"发行版"三个字误导**：本文后面讨论的所有机制（宏块格式、编码器、缓存、向量索引落盘）都是**上游主干的机制**，OceanSeek 没有重写存储引擎，它是把 OceanBase 的共享存储形态原样开源。所以读这篇文章的收益，对理解 OceanBase 商业版同样成立。

---

## 2. 三层解耦：把"可靠性"从算力里拆出来

### 2.1 结构

```mermaid
graph TB
    subgraph app["👤 应用与 Agent"]
        A1["MySQL 客户端"]
        A2["Agent / RAG 服务"]
    end

    subgraph compute["🧮 计算层 OBServer"]
        C1["SQL 引擎"]
        C2["事务引擎"]
        C3["存储引擎 + LSM"]
        C4["本地 SSD 热缓存"]
        C5["AI 函数 / UDF"]
    end

    subgraph log["📜 日志层 LogService"]
        L1["LogService Replica A"]
        L2["LogService Replica B"]
        L3["LogService Replica C"]
    end

    subgraph obj["☁️ 对象存储 S3"]
        O1["租户共享区 tenant 层"]
        O2["节点私有区 server 层"]
    end

    A1 -->|"SQL"| C1
    A2 -->|"SQL / 混合搜索"| C1
    C1 --> C2 --> C3
    C3 <-->|"redo 写入 / 回放"| L1
    L1 <-.->|"Paxos 多数派"| L2
    L1 <-.->|"Paxos 多数派"| L3
    C3 <-->|"宏块读写"| O1
    C3 <-->|"SLOG / ckpt / 私有宏块"| O2
    C4 -.->|"cache 命中直接返回"| C3

    style A1 fill:#74B9FF,stroke:#0984E3,color:#2D3436,stroke-width:2px
    style A2 fill:#74B9FF,stroke:#0984E3,color:#2D3436,stroke-width:2px
    style C1 fill:#0984E3,stroke:#0770C2,color:#fff,stroke-width:2px
    style C2 fill:#0984E3,stroke:#0770C2,color:#fff,stroke-width:2px
    style C3 fill:#0984E3,stroke:#0770C2,color:#fff,stroke-width:2px
    style C4 fill:#FDCB6E,stroke:#E0B050,color:#2D3436,stroke-width:2px
    style C5 fill:#0984E3,stroke:#0770C2,color:#fff,stroke-width:2px
    style L1 fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style L2 fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style L3 fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style O1 fill:#636E72,stroke:#2D3436,color:#fff,stroke-width:2px
    style O2 fill:#636E72,stroke:#2D3436,color:#fff,stroke-width:2px
    style app fill:#E8F4FD,stroke:#0984E3,color:#2D3436
    style compute fill:#DFF9F4,stroke:#00B894,color:#2D3436
    style log fill:#F0EBFA,stroke:#6C5CE7,color:#2D3436
    style obj fill:#ECEFF1,stroke:#636E72,color:#2D3436
```

三层里最关键的一句话是：**持久性不再由计算层负责**。

- 事务日志的持久化与多数派确认由独立日志服务完成（`src/logservice/palf` 里是 PALF，即 Paxos 协议库）；
- 全量数据落在对象存储，对象存储自己保证持久性；
- 计算节点只剩本地 SSD 缓存，节点本身可以随时销毁。

于是"计算层要不要存三份"这个问题被消掉了。官方给出的账是：单副本计算相比传统三副本架构，算力成本降 66%（2/3）；两副本降 33%。这个数是结构性的，不是调优出来的。

### 2.2 但"可靠性"并没有被减法掉

这里有个容易被忽略的细节：**日志层保的是 RPO（Recovery Point Objective），共享区保的是"不重复写"**。这是两件事，代码里也是两套机制：

| 目标 | 机制 | 代码锚点 |
|---|---|---|
| 已提交事务不丢（RPO=0） | PALF 多数派持久化 | `src/logservice/palf/` |
| 共享区同一份数据只有一个写者 | SSWriter 租约（lease） | `ob_sswriter_service.h:149` |
| 多副本看到同一份合并产物 | link DAG / link task | `compaction_v2/ob_ss_link_major_task.cpp:22` |

`ObSSWriterService::check_lease()` 的注释写得很清楚：判断本机是不是某个 key 对应组的 sswriter，并返回对应 epoch。而 `check_lease_for_atomic_protocol()` 更进一步——**主租户用 PALF 的 proposal_id 当 epoch，备租户才用租约 epoch**。这说明"谁是写者"这件事在两种角色下的权威来源不同，不能一概而论。

### 2.3 官方给的取舍表，值得原样保留

| 部署形态 | 优点 | 缺点 | 适用 |
|---|---|---|---|
| 单副本计算 + 三副本日志 | 算力成本 -66%；资源占用最少；运维最简；跨 AZ 容灾；RPO=0；扩缩容无需迁数据 | 单节点集群故障需等新节点拉起；RTO 分钟级；读写集中在一个副本 | 成本敏感、非核心、备份/历史库、测试环境 |
| 两副本计算 + 三副本日志 | 主副本故障快切，RTO < 8s；负载可分散；容灾到机房级 | 算力成本翻倍（相比单副本）；部署与状态同步更复杂 | 核心业务、7×24 |

> 🤔 **Think About**：这张表揭示了一个反直觉的事实——"单副本"牺牲的不是持久性（RPO=0 仍然成立），而是**可用性和缓存局部性**。节点挂掉后，那份本地 SSD 缓存一起消失，新节点必须从对象存储重新预热。所以单副本的真正代价是"故障后的一段时间 RT 变长"，而不是"可能丢数据"。这个区分在做架构选型时非常重要。

---

## 3. 对象存储就是文件系统：目录设计里的五个决定

共享存储模式下，对象存储不是"备份目标"，而是**唯一的持久化命名空间**。这意味着 key 的设计等价于文件系统 inode 设计，一步错、处处错。

### 3.1 42 种对象，两套命名空间

`ObStorageObjectType` 枚举定义在 `src/storage/blocksstable/ob_storage_object_type.h`，当前有效值 0–41，`MAX = 42`：

```text
PRIVATE_DATA_MACRO=0           PRIVATE_META_MACRO=1
SHARED_MINI_DATA_MACRO=2       SHARED_MINI_META_MACRO=3
SHARED_MINOR_DATA_MACRO=4      SHARED_MINOR_META_MACRO=5
SHARED_MAJOR_DATA_MACRO=6      SHARED_MAJOR_META_MACRO=7
TMP_FILE=8                     SERVER_META=9
PRIVATE_TABLET_META=10         PRIVATE_SLOG_FILE=11
PRIVATE_CKPT_FILE=12           MAJOR_PREWARM_DATA=13 ...
TENANT_ROOT_KEY=22             SHARED_TABLET_SUB_META=21
SHARED_INC_MAJOR_DATA_MACRO=26 ...
SHARED_MINOR/MAJOR/INC_MAJOR_SSTABLE_CTRL=33/34/35
SHARED_*_LOCK=36..41           MAX=42
```

类型号同时是文件后缀：`.T6` 就是共享 major 数据宏块。这个设计让"从对象 key 反推对象类型"变成一次字符串解析，不需要额外索引。

### 3.2 目录树

```mermaid
graph LR
    R["(object_storage_root)"]
    R --> CL["cluster_(cid)"]
    CL --> SV["server_(svr) 节点私有区"]
    CL --> TN["tenant_(tid) 租户共享区"]

    SV --> S1["server_slog/seq(id).T11"]
    SV --> S2["(tid)_(epoch)/tablet_data/"]
    SV --> S3["(tid)_(epoch)/slog, ckpt"]
    SV --> S4["(tid)_(epoch)/macro_cache_ckpt/"]

    TN --> T1["TENANT_ROOT_KEY.T22"]
    TN --> T2["ls/(ls_id)/..."]
    TN --> T3["tablet/(tablet_id)/(reorg_scn)/"]
    TN --> T4["mark_sweep_gc_diag/round(n)/"]

    T3 --> M1["mini/sstable/op_(op)/data/seq(seq).T2"]
    T3 --> M2["minor/sstable/op_(op)/meta/seq(seq).T5"]
    T3 --> M3["major/sstable/cg_(cg)/op_(snapshot)/data/seq(seq).T6"]
    T3 --> M4["inc_major/sstable/cg_(cg)/op_(op)/...T26-T29"]
    T3 --> M5["major/prewarm_info/scn(scn).T13-T16"]

    style R fill:#6C5CE7,stroke:#5A4BD1,color:#fff,stroke-width:2px
    style CL fill:#636E72,stroke:#2D3436,color:#fff,stroke-width:2px
    style SV fill:#FDCB6E,stroke:#E0B050,color:#2D3436,stroke-width:2px
    style TN fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style S1 fill:#74B9FF,stroke:#0984E3,color:#2D3436,stroke-width:2px
    style S2 fill:#74B9FF,stroke:#0984E3,color:#2D3436,stroke-width:2px
    style S3 fill:#74B9FF,stroke:#0984E3,color:#2D3436,stroke-width:2px
    style S4 fill:#74B9FF,stroke:#0984E3,color:#2D3436,stroke-width:2px
    style T1 fill:#E17055,stroke:#C0392B,color:#fff,stroke-width:2px
    style T2 fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style T3 fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style T4 fill:#E17055,stroke:#C0392B,color:#fff,stroke-width:2px
    style M1 fill:#55EFC4,stroke:#00B894,color:#2D3436,stroke-width:2px
    style M2 fill:#55EFC4,stroke:#00B894,color:#2D3436,stroke-width:2px
    style M3 fill:#55EFC4,stroke:#00B894,color:#2D3436,stroke-width:2px
    style M4 fill:#55EFC4,stroke:#00B894,color:#2D3436,stroke-width:2px
    style M5 fill:#FDCB6E,stroke:#E0B050,color:#2D3436,stroke-width:2px
```

仓库自带一份非常详细的目录说明（`docs/architecture_design/storage/directory-structure.md`，563 行），这是我在开源数据库项目里见过的最细的对象存储布局文档之一。它给出的路径模板可以直接对着代码核：

```text
# 共享 Major 数据宏块（cg_0，major_snapshot=1711234567）
<root>/cluster_1/tenant_1002/tablet/500021/100/major/sstable/cg_0/op_1711234567/data/seq2.T6

# 私有数据宏块（server_3 的租户 1002）
<root>/cluster_1/server_3/1002_1/tablet_data/500021/8/data/svr3op17seq5.T0
```

### 3.3 五个关键决定，以及它们为什么必须这样

| 决定 | 具体做法 | 不这样做会怎样 |
|---|---|---|
| **一 cluster 一根** | `cluster_<cid>/` 在最外层 | 同 bucket 多集群会互相干扰 GC 前缀列举 |
| **私有区/共享区二分** | `server_<svr>` 有，`tenant_<tid>` 无 | 私有数据（SLOG、ckpt）必须每节点独立，混在共享区会导致多副本写冲突 |
| **每层都带 epoch** | `tenant_epoch`、`ls_epoch` | 租户/LS 重建后新旧对象同 key，读到上一世的数据 |
| **tablet 下嵌 reorg_scn** | `tablet/<id>/<reorganization_scn>/` | split/transfer 后新旧数据撞路径；嵌一层后新旧并存，旧路径交给 GC 收 |
| **op / seq 分离** | `op_<op>/` 目录 + `seq<seq>` 文件名 | `op` 表达"代际"（mini/minor 是 compaction op_id，major 是 major_snapshot，DDL 是 ddl_build_id），`seq` 表达"同代际内第几块" |

第四条尤其能说明问题。`reorganization_scn` 的来源在代码里就一行：

```cpp
// src/storage/tablet/ob_tablet.h:752
share::SCN get_reorganization_scn() const { return tablet_meta_.transfer_info_.transfer_start_scn_; }
```

**tablet 重组的版本水位，直接借用了 transfer 的起始 SCN。** 换句话说，transfer/split 不只是元数据搬家，它同时定义了"共享区里这块 tablet 的物理代际"。这是一个很省事也很危险的设计：省事在于不用额外发明一个版本号，危险在于 transfer 的语义变了下游全部受影响。

### 3.4 写策略是一个位掩码，不是枚举

这个细节很容易看错。`ObStorageObjectTypeBase::write_strategy()` 返回 `uint8_t`，看起来像枚举，实际是**按位标志**：

```cpp
// src/share/io/ob_io_define.h:403-413
enum class ObStorageObjectWriteStrategy : uint8_t {
  WRITE_THROUGH = 0,                        // 直写对象存储
  WRITE_BACK = 1,                           // 先写本地缓存，盘不够回退远端
  WRITE_THROUGH_AND_TRY_WRITE_LCACHE = 2,   // 前台直写远端，后台顺手写本地
  INVALID_WRITE_STRATEGY = 3
};
```

判断方式在 `ob_storage_object_type.cpp:441-447`：`write_strategy() & (1 << strategy)`。所以：

- `2`（`1<<1`）= 只开 `WRITE_BACK`
- `7`（`0b111`）= 三个都开，共享 mini/minor/major 宏块走这类
- `5`（`0b101`）= 直写 + try-lcache

| 策略 | 语义 | 谁在用 |
|---|---|---|
| `WRITE_THROUGH` | 同步上传远端才算成功 | 元数据、控制行等强一致对象 |
| `WRITE_BACK` | 先落本地，空间不足才回退 | 私有宏块（`T0/T1`，返回 2） |
| `WRITE_THROUGH_AND_TRY_WRITE_LCACHE` | 远端成功即成功，本地缓存尽力而为 | 共享宏块（`T2..T7`，返回 7） |
| `pin_local` | 从不上传远端 | `SERVER_META.T9`、`TENANT_DISK_SPACE_META.T17` |

> 💡 **Key Point**：共享宏块用 `WRITE_THROUGH_AND_TRY_WRITE_LCACHE` 而不是 `WRITE_BACK`，是因为写它的场景几乎都是 compaction 上传——数据本来就要进共享区，本地缓存只是"顺手给读路径留个热副本"。反过来说，如果 compaction 写本地失败，不应该让整个合并失败。

### 3.5 原子写：对象存储没有 rename

对象存储没有原子 rename，所以"先写临时文件再改名"这套本地惯例在这里不成立。代码里的处理是两段式：

```text
<local_regular_path>.T<type>            ← 正式文件
<local_regular_path>.T<type>.tmp.<seq>  ← 本地原子写中间态
<local_tmp_path>/seg<seg>.T8.deleted    ← 仅 TMP_FILE 的逻辑删除标记
```

注意两点，仓库文档里也特意声明了（`directory-structure.md` §5）：

- `.tmp.<seq>` 只对**本地**上下文生效（`ObPathContext::set_atomic_write_ctx` 强制 `is_local_cache_ = true`，远程上下文用这两种标志会 `is_valid()` 直接失败）；
- `.deleted` **不是通用 tombstone**，目前只有 `TMP_FILE` 会加，也不能推广到私有宏块或共享元数据。

真正保证"远端对象不半截"的，是另一个机制：**新内容写新 key，元数据切换引用**。旧的 key 由 GC 按引用水位回收。这条路避开了 rename，代价是必须有一套能算准"谁还在引用"的 GC——这就是第 7 节 mark-sweep 存在的理由。

---

## 4. 写路径：LSM 在共享存储上被改了什么

### 4.1 一次写入要经过谁

```mermaid
sequenceDiagram
    autonumber
    box rgb(232,245,253) 计算层
        participant SQL as 🧮 SQL 引擎
        participant MEM as 📝 MemTable
        participant MINI as 📦 Mini SSTable
        participant SS as 🔌 SS 写入门面
    end
    box rgb(220,247,235) 日志层
        participant LOG as 📜 LogService
    end
    box rgb(240,235,250) 共享存储
        participant LC as 💾 本地 SSD 缓存
        participant OSS as ☁️ 对象存储
    end

    SQL->>MEM: 1. 写事务（redo 先行）
    MEM->>LOG: 2. 提交 redo，等多数派
    LOG-->>MEM: 3. 多数派确认（RPO=0）
    MEM->>MINI: 4. 冻结转储（freeze）
    MINI->>SS: 5. 上传 mini SSTable 宏块
    SS->>OSS: 6. WRITE_THROUGH_AND_TRY_WRITE_LCACHE
    SS->>LC: 7. 顺手落一份本地副本
    Note over SS: 仅 SSWriter（租约持有者）上传<br/>其余副本 link
```

第 6 步的调用链在仓库文档里给全了（`quickstart-for-newcomers.md` Page 8）：

```text
ObSharedMacroBlockMgr::do_write_block()      ob_shared_macro_block_manager.cpp:219
  → ObMacroBlockHandle::async_write()        ob_macro_block_handle.cpp:171
  → ObObjectManager::async_write_object()    ob_object_manager.h:465
  → ObStorageObjectHandle::ss_async_write()  ob_storage_object_handle.cpp:305
  → ObSSObjectAccessUtil::async_write_file() ob_ss_object_access_util.h:39
  → ObTenantFileManager::async_write_file()  ob_file_manager.cpp:1503
  → ObSSBaseWriter::aio_write()              ob_ss_reader_writer.h:90
```

**关键点在多副本这一段。** Shared-Nothing 下每个副本各合并一次，写放大 = 合并代价 × 副本数。共享存储下，合并产物在共享区只存在一份：

```cpp
// src/storage/compaction_v2/ob_ss_link_major_task.cpp:22-59
int ObTabletSSLinkMajorTask::process()
{
  ...
  } else if (is_inc_major_merge(merge_type_) ?
      compaction_scn_ <= tablet_handle.get_obj()->get_last_inc_major_snapshot_version() :
      compaction_scn_ <= tablet_handle.get_obj()->get_last_major_snapshot_version()) {
    LOG_INFO("already linked with higher major", ...);   // 已经 link 过更高的 major，直接跳过
  } else if (FALSE_IT(transfer_scn = tablet_handle.get_obj()->get_reorganization_scn())) {
  } else if (OB_FAIL(find_target_major_(transfer_scn, ...))) {
```

流程是三步：**先查本地是否已经 link 了更高的 major（有就什么都不做）→ 在共享区找到目标 major（`find_target_major_`，见 `:61`）→ 让本地 tablet 指过去（`do_link_`）**。

这就把写放大从 `N × merge_cost` 变成 `1 × merge_cost + N × link_cost`。link 只改元数据引用，不动数据。

### 4.2 写放大账

假设三副本、每天一次 major、单次 major 重写全量 `D` 字节：

| 形态 | 单次 major 写入量 | 说明 |
|---|---|---|
| Shared-Nothing 三副本 | `3D`，再加副本间复制流量 | 每副本各自合并；数据复制走网络 |
| 共享存储三副本 | `D`（上传一次），其余副本 link | 上传走对象存储；link 只有元数据 |
| 共享存储单副本 | `D` | 上传一次即完成 |

再叠加 inc-major（增量合并，只写自上次 major 以来的变化），"每天重写全量"这件事本身被削弱了一层。`SHARED_INC_MAJOR_*` 这一组对象类型（`T26`–`T29`）就是为它存在的。

> ⚠️ **别急着下结论**：写放大变小不代表总成本变小。上传 2MB 宏块到对象存储的**时延**比写本地盘高一个数量级，所以共享存储省的是带宽和次数，不省 latency。它必须靠"批量 + 异步 + 缓存"把 latency 藏起来，这正是下面两节的主题。

### 4.3 一条容易踩的推论

如果多副本都 link 同一份 major，那么"合并"这件事就不再是每个副本的本地优化问题，而是**集群级调度问题**：谁触发、什么时候触发、合并到哪个 snapshot。代码里对应的入口是：

```cpp
// src/storage/compaction_v2/ob_ss_schedule_tablet_func.h:16
struct ObSSScheduleTabletFunc final : public ObScheduleTabletFunc
{
  // MediumLoop 构造方式：按普通模式调度，不使用 SSWindowLoop 的本轮 Writer DAG quota。
  ObSSScheduleTabletFunc(const int64_t merge_version, ...);
  // SSWindowLoop 构造方式：使用外层 Writer DAG quota
  ObSSScheduleTabletFunc(const int64_t target_scn, int64_t &writer_schedule_quota, const int64_t loop_cnt);
  ...
private:
  int schedule_link_major_dag_(...);   // ★ 调度"链接共享 major"的 DAG
};
```

注意那两个构造函数：一个走 `MediumLoop`（普通调度），一个走 `SSWindowLoop`（带 writer DAG quota）。**同一件事在两种循环里有两种节奏**——这是"合并被集中化"之后的必然产物：调度器要同时考虑"合并的收益"和"共享区上传窗口的容量"。

---

## 5. 编码：压缩率的来源不是 zstd

很多人以为 OceanBase 的"高压缩"来自 zstd 参数调得好。翻代码会发现不是。

### 5.1 三层粒度

```mermaid
graph TB
    SST["SSTable（一个 tablet 的一个层级）"]
    MB["宏块 Macro Block<br/>2MB · 最小 IO 单位"]
    MIC["微块 Micro Block<br/>≤256KB · 编码单位 · 索引定位单位"]
    COL["列编码<br/>10 种编码器 + 位打包属性"]
    CMP["块级压缩<br/>lz4 / snappy / zstd"]

    SST --> MB --> MIC --> COL
    MIC -.->|"编码后再压缩"| CMP

    style SST fill:#6C5CE7,stroke:#5A4BD1,color:#fff,stroke-width:2px
    style MB fill:#0984E3,stroke:#0770C2,color:#fff,stroke-width:2px
    style MIC fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style COL fill:#FDCB6E,stroke:#E0B050,color:#2D3436,stroke-width:2px
    style CMP fill:#E17055,stroke:#C0392B,color:#fff,stroke-width:2px
```

- 宏块固定 2MB：`OB_DEFAULT_MACRO_BLOCK_SIZE = 2 << 20`（`deps/oblib/src/lib/ob_define.h:2009`）；
- 微块上限 256KB：`DEFAULT_MICRO_MAX_SIZE = 256 * 1024`（`ob_imicro_block_writer.h:296`），实际目标大小由 `store_desc.get_micro_block_size()` 决定（`ob_macro_block_writer.cpp:69`）；
- 编码器的缓冲区直接按宏块大小申请：`DEFAULT_DATA_BUFFER_SIZE = OB_DEFAULT_MACRO_BLOCK_SIZE`（`ob_micro_block_encoder.h:57`）——因为编码是"整块内存里就地做"的。
- 压缩算法可选 `lz4_1.0` / `snappy_1.0` / `zstd_1.3.8` / `zstd_1.5.7`（`ob_config_helper.cpp:369-372`）。

顺序是**先按列编码，再对编码结果做块压缩**。这个顺序很关键：zstd 擅长的是"重复模式"，而编码已经把"按列聚类的重复"吃掉了一部分；反过来如果先压缩再编码，列编码就无从下手。

### 5.2 十种编码器

`ObColumnHeader::Type`（`ob_block_sstable_struct.h:196-209`）：

| 编码 | 适合的数据 | 直观效果 |
|---|---|---|
| `RAW` | 无规律 / 大对象 | 兜底，永不失败 |
| `DICT` | 低基数枚举、状态码 | 字典 + 索引 |
| `RLE` | 连续重复（时序同一设备） | 游程 |
| `CONST` | 整块同值 | 只存一次 |
| `INTEGER_BASE_DIFF` | 单调递增整数（自增 ID、时间戳） | 差分 + 位打包 |
| `STRING_DIFF` | 定长且前缀高度相似（UUID、URL） | 首行 + 差分 |
| `HEX_PACKING` | 十六进制字符串 | 两字符压一字节 |
| `STRING_PREFIX` | 共享长前缀（路径、域名） | 前缀树 |
| `COLUMN_EQUAL` | 多列重复（宽表冗余列） | 列间引用 |
| `COLUMN_SUBSTR` | 一列是另一列子串 | 列间引用 + 偏移 |

外加一组 `Attribute` 位：`FIX_LENGTH`、`HAS_EXTEND_VALUE`、`BIT_PACKING`、`LAST_VAR_FIELD`、`IS_TRANS_VERSION`（`:211-219`）。所以同一个"编码类型"下还有不同的存储细节，不只是十选一。

### 5.3 选哪个？贪心 + 早停

选择逻辑在 `ObMicroBlockEncoder::choose_encoder()`（`encoding/ob_micro_block_encoder.cpp:1621`）。结构可以概括成：

```cpp
// 简化后的骨架，行号对应真实代码
ObIColumnEncoder *choose = try_encoder<ObRawEncoder>(...);      // :1632 兜底必成功
int64_t acceptable_size = choose->calc_size() / 4;              // :1641 ★ 25% 阈值
// 依次尝试：DICT → 上一块用过的编码 → COLUMN_EQUAL → COLUMN_SUBSTR
//          → RLE/CONST（仅当 distinct <= 行数/2，:1704）
//          → INTEGER_BASE_DIFF → STRING_DIFF → STRING_PREFIX → HEX_PACKING
// 规则：谁算出来更小就换谁；一旦 <= acceptable_size 就 try_more = false，提前收工
```

三个值得注意的实现细节：

1. **`acceptable_size = raw_size / 4`**：只要压到原始体积的 1/4 就停止继续尝试。这不是"最优"，是"够好就停"。对于一张宽表几十列、每块要走完十个候选的场景，这个早停省下的是 CPU 时间——而 AI 场景里 CPU 常常比磁盘更紧。
2. **`cc.detected_encoders_[...]` 预扫描**：`prescan` 先统计 distinct 数、定长性等特征，明显不合适的编码器直接跳过（如 `:1704` 只有当 `distinct_cnt <= row_count/2` 才尝试 RLE/CONST）。
3. **列间引用要防环**：`!cc.is_refed_` 判断某列是否已被别的列引用，被引用过的列不再回头去引用别人（`:1662`、`:1683`）。

### 5.4 自适应微块：用上一批的压缩比反过来决定切多小

这是我觉得最容易被忽略的一处工程细节。微块切多小，是"编码效果好"和"IO 次数少"之间的权衡；固定值必然对某类数据是错的。代码里的做法是**用最近一批微块的实际压缩比做回归预测**：

```cpp
// src/storage/blocksstable/ob_macro_block_writer.cpp:338-380
int ObMicroBlockAdaptiveSplitter::check_need_split(...) const
{
  ...
  } else {
    const int64_t adaptive_row_count = MAX(min_micro_row_count_,
        DEFAULT_MICRO_ROW_COUNT - (micro_size - split_size) / split_size);   // :356
    const int64_t compression_ratio = micro_row_count <= DEFAULT_MICRO_ROW_COUNT ?
      compression_infos_[micro_row_count].compression_ratio_ : compression_infos_[0].compression_ratio_;
    const int64_t estimate_micro_size = micro_size * compression_ratio / 100;  // ★ 估算压缩后大小
    if (estimate_micro_size < split_size) {
      is_split = false;                                    // 压完还不到阈值，继续塞
    } else if (micro_row_count >= adaptive_row_count || ...) {
      is_split = true;                                     // 行数够了，切
    }
  }
```

配套的统计是按**行数分桶**的（`compression_infos_[micro_row_count]`，桶数 `DEFAULT_MICRO_ROW_COUNT + 1`），`update_compression_info()` 每次真实压缩后回填（`:372` 定义；调用点在 `:1765`）。

也就是说，写入端在同时学两件事：**"这种数据压得动吗"**（压缩比）和**"多塞 16 行还划算吗"**（行数分桶）。这是一个很小的在线自适应系统，但它解释了为什么同一份数据在不同表上压出来的块大小不一样。

### 5.5 行存、列存、混存：不是为了 OLAP 才做的

表级存储格式存在 `ObStorageSchema` 里，`STORAGE_SCHEMA_VERSION_V7` 的注释直接写明了它为谁而加（`src/storage/ob_storage_schema.h:461`）：

```cpp
static const int64_t STORAGE_SCHEMA_VERSION_V7 = 7;  // add for minor_row_store_type and skip_index_level in 4.5.1
```

`skip_index_level` 是列存/分析型负载的关键：它决定微块/宏块上要不要额外存聚合行（min/max/sum/null count 之类），供扫描时跳过整个块。`ObMicroBlockDesc` 里那个 `aggregated_row_` 字段（`ob_imicro_block_writer.h:33`）就是这条通路的载体。

> 💡 **Key Point**：skip index 是"用写放大换读放大"的经典手段——每个宏块多存几十字节聚合，就能在扫描时整块跳过。对 AI 场景里的"时间范围 + 标签过滤"特别有效，因为这类条件往往能让 99% 的块被跳过。

---

## 6. 读路径：三级缓存把"毫秒"变成"微秒"

对象存储的首次字节延迟在几十到几百毫秒量级；数据库点查要求是亚毫秒。中间差三个数量级，只能靠缓存桥接。

### 6.1 三级结构

```mermaid
graph LR
    Q["SELECT / 混合搜索"]
    BC["Block Cache<br/>（内存，解压后的微块）"]
    MMC["Mem Macro Cache<br/>observer 内存<br/>极热 2MB 宏块"]
    MC["Micro Cache<br/>本地 SSD · ≤128KB<br/>ARC 替换"]
    MAC["Macro Cache<br/>本地 SSD · 2MB 粒度"]
    OSS["对象存储<br/>毫秒级"]

    Q --> BC
    BC -->|miss| MMC
    MMC -->|miss| MC
    MC -->|miss| MAC
    MAC -->|miss| OSS

    style Q fill:#6C5CE7,stroke:#5A4BD1,color:#fff,stroke-width:2px
    style BC fill:#74B9FF,stroke:#0984E3,color:#2D3436,stroke-width:2px
    style MMC fill:#FDCB6E,stroke:#E0B050,color:#2D3436,stroke-width:2px
    style MC fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style MAC fill:#0984E3,stroke:#0770C2,color:#fff,stroke-width:2px
    style OSS fill:#636E72,stroke:#2D3436,color:#fff,stroke-width:2px
```

| Cache | 介质 | 粒度 | 解决的问题 | 主类 |
|---|---|---|---|---|
| Macro Cache | 本地 SSD | 完整 2MB 宏块 | 二次访问不去远端 | `ObSSMacroCacheMgr` |
| Micro Cache | 本地 SSD | 微块（≤128KB） | 只需几 KB 时不必拉 2MB | `ObSSMicroCache` |
| Mem Macro Cache | 内存 | 极热宏块 | 命中即微秒级 | `ObSSMemMacroCache` |

### 6.2 为什么微块缓存是必选项，而不是优化项

一次按主键的点查，实际需要的字节数大约是：微块头 + 该行 + 索引项，几 KB 到几十 KB。如果只按 2MB 宏块取，读放大是 **100~400 倍**。在本地盘上这还能忍（顺序读很快），在对象存储上就是"每次点查都付一次 S3 请求 + 2MB 流量"。

微块缓存把粒度降到微块级（`SS_MICRO_CACHE_MAX_BLOCK_SIZE = 128 * 1024`，`ob_ss_micro_cache_define.h:132`），于是：

- 首次访问：拉整个 2MB 进 macro cache，同时把用到的微块拆进 micro cache；
- 后续访问同一个宏块里的其他行：命中 micro cache，零远端 IO。

### 6.3 用 ARC 而不是 LRU

这是一个不显眼但很说明问题的选择。`ob_ss_micro_cache_define.h:135-145` 定义了一整套 ARC 段：

```cpp
// [ARC cache algo settings]
static constexpr int64_t SS_ARC_SEG_COUNT = 4;
static constexpr int64_t SS_ARC_T1 = 0;     // 近期一次访问
static constexpr int64_t SS_ARC_B1 = 1;     // T1 的 ghost 队列
static constexpr int64_t SS_ARC_T2 = 2;     // 近期多次访问
static constexpr int64_t SS_ARC_B2 = 3;     // T2 的 ghost 队列
static constexpr int64_t SS_ARC_HANDLE_OP_MAX_COUNT = 500;
static constexpr int64_t SS_ARC_FETCH_MULTIPLE = 8;
static constexpr int64_t SS_ARC_LIMIT_PCT = 70;   // 高水位：用到 70% 才收缩
static constexpr int64_t SS_LIMIT_PREWARM_SHRINK_PCT = 90;  // 预留给 prewarm
```

为什么是 ARC？因为 AI 负载的访存分布是**双峰**的：

- 一峰是热点（当前会话的 Agent 记忆、刚上传的向量集群），高频重复访问；
- 另一峰是一次性大扫描（建索引、跑 RAG 召回候选、批量导出）。

纯 LRU 在遇到大扫描时会把热点全部冲掉（经典的 scan pollution）；ARC 用 B1/B2 ghost 队列记录"被淘汰但仍然可能回来的块"，可以在扫描结束前就自适应把权重挪回 T2，不必等扫描结束再重建。

> 🤔 **Think About**：ARC 在学术上是 2003 年的东西，工程上却很少见（并发、持久化、回收都麻烦）。这里还叠加了两道：`SS_ARC_LIMIT_PCT = 70` 让它在 70% 水位就开始收缩（给突发留余量），`SS_LIMIT_PREWARM_SHRINK_PCT = 90` 给 prewarm 预留 10%。这两个数说明设计者预期的是"缓存长期接近满"的运行状态——这在只有 SSD 做缓存、对象存储做底座的架构里是必然的。

### 6.4 主动预热：不等访问，先把块搬过来

缓存只在"被访问过"之后才有效，而共享存储有两个场景会制造"批量首次访问"：

1. **major 合并完成**：新的 major SSTable 全在共享区，没有任何节点读过；
2. **切主 / 副本上线**：新 leader 的本地缓存是空的。

对应两套代码：

- `src/storage/shared_storage/prewarm/`：`ObSSBasePrewarmer`、`ObLSPrewarmHandler`、`ObPrewarmParallelismController`，以及 `MAJOR_PREWARM_*`（`T13`–`T16`）这套专门记录"哪些块该预热"的对象类型；
- 表级策略 `HOT / AUTO / COLD`（`ob_storage_cache_common.h:99` 的 `is_hot_or_auto_or_cold`），配合 `default_storage_cache_policy` 配置项。被标为 `HOT` 的表，其数据倾向于常驻本地；`COLD` 的允许被淘汰。

这其实构成了一条完整的"冷热分层"闭环：**表级策略决定意图 → prewarm 决定搬运 → ARC 决定淘汰**。三者各自可调，也各自可能成为瓶颈。

### 6.5 一次读的完整链路

对第一次访问，链路是这样的（仓库文档 Page 4 给的版本）：

```text
ObTableScanIterator::init()                      src/storage/access/ob_table_scan_iterator.h:47
  → ObObjectManager::async_read_object()         src/storage/blocksstable/ob_object_manager.h:462
  → ObStorageObjectHandle::ss_async_read()       src/storage/blocksstable/ob_storage_object_handle.cpp:283
  → ObSSObjectAccessUtil::async_pread_file()     src/storage/shared_storage/ob_ss_object_access_util.h:31
  → 具体 reader（宏块缓存 / 微块缓存 / 远端）
```

注意 `src/sql/` 里**没有任何共享存储相关代码**。SQL 引擎完全看不到"对象存储"这个概念，它只知道"向存储引擎要一行"。这个分层是刻意维持的：正因为 SQL 层对存储形态透明，同一套 SQL 引擎才能同时跑本地盘和共享存储两种形态。

---

## 7. 对象存储工程学：原子、配额、回收

这一节讲的都是"不性感但决定成败"的东西。

### 7.1 配额是棵树，不是几个数字

本地 SSD 缓存要和私有数据、SLOG、tmp 文件抢同一块盘。代码里的做法是一棵 `ObDiskSpaceLimiter` 父子树（`src/storage/shared_storage/ob_disk_space_limiter.h:18`）：

```cpp
int add_child(ObDiskSpaceLimiter *node);
bool has_children();      // share-tenant limiter 检查 meta/user tenant 是否都挂上了
int64_t get_used() const;
int set_max(const int64_t max);
int update_max(const int64_t delta_max);
// force_update_used: 允许 used_ 暂时 > max_，用于重启/回放/calibrate 期间
```

那条 `force_update_used` 的注释值得单独看：

> During restart / replay / calibration, the in-memory quota hierarchy (especially the share-tenant limiter) can be temporarily incomplete before the meta/user tenant pair is fully created and attached. In that window, updating used_ via acquire() may fail with `OB_SERVER_OUTOF_DISK_SPACE` even though the "calibrated" used_ reflects the real on-disk usage.

翻译过来：**启动瞬间，配额树的父子关系还没建立完，但盘上的字节是真的**。这时候如果严格校验，系统会自己把自己判成"磁盘满"然后起不来。所以留了一个"暂时允许 used > max"的口子。

这类问题是共享存储架构的典型税：本地盘从"我的盘"变成了"大家共享的缓存"，配额、记账、恢复顺序全部要重做。

### 7.2 GC：为什么必须是 mark-sweep

对象存储里"谁还在用这个 2MB 宏块"是一个分布式问题：多个副本、多个版本、正在跑的合并都可能引用它。用引用计数会在并发下失控（计数怎么原子地跨节点加减？删除失败怎么办？）。所以这里用的是**标记-清除**：

```mermaid
stateDiagram-v2
    [*] --> Study: 一轮 MarkSweep 开始
    Study --> ElectExecutor: 抢 SharedGC control row
    ElectExecutor --> Mark: IDLE → DOING，写入 server_id
    Mark --> Diagnose: 生成 del/kept 诊断文件
    Diagnose --> Sweep: 按桶删除未被标记对象
    Sweep --> Done
    Done --> [*]
    ElectExecutor --> Takeover: 发现旧 executor 失效
    Takeover --> Mark

    classDef startStyle fill:#6C5CE7,color:#fff,stroke:#5A4BD1,stroke-width:2px
    classDef electStyle fill:#FDCB6E,color:#2D3436,stroke:#E0B050,stroke-width:2px
    classDef workStyle fill:#0984E3,color:#fff,stroke:#0770C2,stroke-width:2px
    classDef doneStyle fill:#00B894,color:#fff,stroke:#009D7E,stroke-width:2px
    class Study startStyle
    class ElectExecutor,Takeover electStyle
    class Mark,Diagnose,Sweep workStyle
    class Done doneStyle
```

两个细节：

1. **executor 是通过一条控制行抢出来的**，不是靠固定线程。`ObSSMarkSweepGCGenTask::try_acquire_executor_()` 用 SharedGC control row 的事务把 `IDLE → DOING` 并写入自己的 `server_id`；发现旧 executor 失效时可以接管。这样"同一轮只有一个清理者"是**用事务保证的**，不依赖时钟或心跳。
2. **删除决策要落盘成诊断文件**（`mark_sweep_gc_diag/round<round>/{del|kept}/{macros|tablet_meta_scns|study_results}/bkt<bucket>.T32`）。这相当于给每一次删除留了审计轨迹——出问题时可以回答"这个对象是被哪一轮、按什么依据删的"。在海量对象场景下，这个诊断比日志有用得多。

### 7.3 两条 GC 线不要混

| 维度 | 远端 GC | 本地 GC |
|---|---|---|
| 主类 | `ObSSGCService` + `ObSSGCTaskRunner` | `ObTenantGCTask` + `ObBlockGCHandler` |
| 路径 | `src/storage/ss_garbage_collector/` | `src/storage/shared_storage/` |
| 触发 | MarkSweep 轮次 + control row 抢锁 | 每节点 30 秒一次（`GC_INTERVAL = 30s`） |
| 删什么 | 过期共享宏块、LS meta、checkpoint、lock row、失败 GC 产物 | 本地 cache、私有 tablet meta 旧版本、tmp_data |

排查"空间没回收"时如果混在一起看，会绕很久——这是仓库文档里特意强调的一句话，我原样保留。

---

## 8. AI 数据：向量和全文索引为什么不另起一套存储

这是本文最想展开的一节，因为它才是"AI 时代存储"的真正分歧点。

### 8.1 两种做法的分野

| 做法 | 代表 | 代价 |
|---|---|---|
| 数据库 + 独立向量库 | PostgreSQL + Milvus/ES | 双写、双份存储、事务不可跨越、召回结果要应用层合并 |
| 索引落在数据库自己的 SSTable 里 | OceanSeek / OceanBase | 索引必须服从 LSM 的宏块格式、compaction、GC，设计空间受限 |

第二条路的难点不在"能不能存"，而在"存进去之后还能不能快"。OceanBase 的答案是**把向量索引做成一种 SSTable**——不是"数据库里存了个指向外部文件的指针"。

```cpp
// src/storage/blocksstable/vector_index/ob_ivf_sstable_struct.h:107
struct ObIvfSSTableMeta final
{
  OB_UNIS_VERSION(1);
  ...
  int64_t nbits_;                 // 量化位宽
  int64_t fht_algo_version_;      // 旋转算法版本
  int64_t centroid_count_;        // 叶子中心数
  int64_t vector_count_;
  ObIvfCentroidLayout centroid_layout_;   // IVF_CENTROID_FLAT / IVF_CENTROID_HIERARCHICAL
  int64_t parent_centroid_count_;         // 层级中心时的父中心数
```

注意 `centroid_layout_` 和 `parent_centroid_count_`：**它支持一层父中心 + 一层叶子的两级结构**，不是一个扁平 IVF 列表。这直接决定了搜索时"先扫少量父中心、再进叶子"的两段式路径。

### 8.2 量化：1 bit 一个维度

```cpp
// src/share/vector_index/quantization/rabitq_quantization/ob_rabitq_quantizer.cpp:700
int ObRaBitQQuantizer::calc_code_size(const ObQuantizationParams &params, int64_t &size)
{
  BaseCodeLayout layout = {};
  if (1 != params.bits_) {                       // ★ 只支持 1 bit
    ret = common::OB_INVALID_ARGUMENT;
    ...
  } else if (OB_FAIL(BaseCodeLayout::calculate(params.dim_, layout))) {
```

`params.bits_ != 1` 直接报错——**这套量化只支持每维 1 bit**，没有 4bit/8bit 的中间态。

算一下存储差异（1536 维，常见的 embedding 维度）：

| 表示 | 每向量字节数 | 相对 fp32 |
|---|---|---|
| fp32 | 1536 × 4 = 6144 B | 1× |
| int8 量化 | 1536 B | 1/4 |
| **RaBitQ 1bit** | 1536 / 8 = 192 B（另加少量标量） | **约 1/32** |

1/32 不是营销数字，是 `dim/8` 的直接结果。代价是精度：1 bit 每维的信息量极小，必须靠**精确重排（rerank）**把召回补回来。所以这条路线的完整形态是"1bit 粗筛 → 原始向量精排"，而原始向量本身也得存——它通常躺在同一张表的向量列里，由列编码 + 压缩处理。

> ⚠️ **别把它当"压缩算法"理解**：RaBitQ 的 1bit 码不是"存得更省的向量"，而是"用于估算距离的近似码"。它的误差有理论界，且这个界与旋转矩阵的设计强相关——这就是下面 `ObFhtKacRotator` 存在的原因。

### 8.3 旋转：FHT-KAC

```cpp
// src/share/vector_index/quantization/rabitq_quantization/ob_fht_kac_rotator.h:21
class ObFhtKacRotator
{
  static const int32_t CURRENT_FHT_ALGO_VERSION = 1;
  static const int64_t ROUND_COUNT = 4;
  static int generate(common::ObIAllocator &allocator, int64_t dim,
                      ObFhtKacRotator &output, int32_t fht_algo_version = CURRENT_FHT_ALGO_VERSION);
  int rotate(int64_t dim, float *values) const;
private:
  static int64_t sign_bytes_per_round(int64_t dim);
  static int64_t greatest_power_of_two(int64_t dim);
  const uint8_t *signs_;
```

两件事值得注意：

1. **FHT（Fast Hadamard Transform）+ KAC（Kac's Walk）做 4 轮**：用快速变换代替随机正交矩阵乘法，把量化的副作用（各维能量不均）摊平。`greatest_power_of_two` 说明它按 2 的幂处理，非 2 的幂维度有特殊处理。
2. **scale 因子用 int8 存**：`signs_` 是 `uint8_t*`，`sign_bytes_per_round(dim)` —— 随机符号只需要 1 bit，压缩存成字节数组。这就是为什么这个索引即使在"元数据"层面也很省。

### 8.4 DiskBBQ：把 IVF 做成"能放磁盘"的形态

```cpp
// src/storage/blocksstable/vector_index/ob_disk_bbq_algorithm.h:34
class ObDiskBBQAlgorithm final
{
public:
  static int build(...，
                   const quantization::ObFhtKacRotator &rotator,
                   const common::ObIArray<ObIVFSampleRef> &sample_refs,
                   ObIVFBuildRowSink &row_sink,
                   blocksstable::ObIvfSSTableMeta &ivf_meta,
                   int64_t &effective_center_count, ...);

  // 每个向量产出一条 RAW posting 和一条主 posting，
  // 当主残差与另一个中心也相容时，额外产出 SOAR 副 posting。
  static int build_rows_with_centers(...);
private:
  static bool use_flat_centroid(const int64_t vector_count, const int64_t cluster_size)
  {
    return cluster_size >= share::ObVectorIndexParam::MIN_DISK_BBQ_CLUSTER_SIZE   // 64
        && cluster_size <= share::ObVectorIndexParam::MAX_DISK_BBQ_CLUSTER_SIZE   // 65536
        && vector_count > 0 && vector_count <= 3 * cluster_size;
  }
```

三个设计点：

- **RAW + 主 posting + SOAR 副 posting**：一个向量可以被写进不止一个簇（当它离两个中心都近时）。这是在"提高召回"和"略微放大存储"之间取的折中——副 posting 是有条件的，不是无脑复制。
- **小刷新段走 flat 布局**（`use_flat_centroid`）：向量数不超过 3 个簇大小的时候，不值得建层级，直接用扁平中心。这条规则只在"刷新段小"时成立，是典型的"避免为小数据付大结构成本"。
- **簇大小上下限 64 ~ 65536**（`ob_vector_index_util.h:240-241`，默认 384）：下限防止原型（prototype）过度碎片化，上限防止单个簇大到无法在有限 IO 内扫完。

### 8.5 倒排索引也在微块里

全文索引不是外挂。它在 `src/storage/blocksstable/async_index/` 里，和普通数据一样走宏块/微块：

```text
ob_inv_idx_micro_block_writer.cpp     ← 倒排写成微块
ob_inv_idx_macro_block_writer.cpp     ← 微块装进宏块
ob_inv_idx_agg_data_encoder.cpp       ← 块级聚合（供打分剪枝）
ob_inv_idx_bm25_max_score_aggregator.cpp  ← BM25 上界聚合
```

`ob_inv_idx_bm25_max_score_aggregator` 这个名字透露了核心优化：**在每个块上预存 BM25 分数的上界**。查询时如果某个块的上界低于当前 top-K 阈值，整块跳过——这就是 WAND/Block-Max WAND 那类算法的分布式存储版本。

而"异步全文索引"（官方文档提到"可将索引维护改为后台增量刷新，以一定的可见延迟换取写入与查询性能"）在代码里对应 `async_index` 这个目录名本身：索引不再随写入同步更新，而是后台增量刷。这是一个明确的取舍——**用可见延迟换写放大**。

### 8.6 三类索引，同一套底座

```mermaid
graph TB
    SQL["一条 SQL：WHERE tag=? <br/>AND MATCH(text,?) <br/>ORDER BY l2_distance(vec,?)"]
    OPT["优化器：规则 + 代价选择"]
    subgraph idx["📇 索引层（都是 SSTable）"]
        BT["Btree / 标量索引"]
        INV["倒排索引<br/>微块 + BM25 上界聚合"]
        IVF["向量索引 IVF-SSTable<br/>1bit 码 + 层级中心"]
    end
    subgraph store["💾 共享存储底座（复用）"]
        MB["宏块格式 2MB"]
        CACHE["三级缓存"]
        CMP["compaction / snapshot / GC"]
    end
    RRF["库内融合排序<br/>RRF / WEIGHT_SUM / MINMAX"]

    SQL --> OPT
    OPT --> BT
    OPT --> INV
    OPT --> IVF
    BT --> MB
    INV --> MB
    IVF --> MB
    MB --> CACHE
    MB --> CMP
    INV --> RRF
    IVF --> RRF

    style SQL fill:#6C5CE7,stroke:#5A4BD1,color:#fff,stroke-width:2px
    style OPT fill:#74B9FF,stroke:#0984E3,color:#2D3436,stroke-width:2px
    style BT fill:#FDCB6E,stroke:#E0B050,color:#2D3436,stroke-width:2px
    style INV fill:#FDCB6E,stroke:#E0B050,color:#2D3436,stroke-width:2px
    style IVF fill:#FDCB6E,stroke:#E0B050,color:#2D3436,stroke-width:2px
    style MB fill:#0984E3,stroke:#0770C2,color:#fff,stroke-width:2px
    style CACHE fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style CMP fill:#00B894,stroke:#009D7E,color:#fff,stroke-width:2px
    style RRF fill:#55EFC4,stroke:#00B894,color:#2D3436,stroke-width:2px
    style idx fill:#FFF6E5,stroke:#E0B050,color:#2D3436
    style store fill:#E3F2FD,stroke:#0984E3,color:#2D3436
```

这张图是本文的核心论点：**"混合搜索"在存储层面的本质，是三类索引共享同一套 IO 栈**。因为它们都是宏块、都在同一个缓存里、都被同一次 compaction 处理、都进同一份快照——所以"一条 SQL 完成多路召回"在工程上才可行，否则只是三个系统拼起来。

代价也要说清楚：索引和数据耦合意味着**索引的物理布局受 LSM 约束**。比如 HNSW 这类需要随机图遍历的结构在 LSM 上很难高效维护（图结构一改就要重写大块），所以这里看到的是 IVF 系（可按簇重写）而不是 HNSW，HNSW 相关代码在 `src/sql/das/iter/` 和插件层（`ObPluginVectorIndexService`）。这不是"不做 HNSW"，而是"在共享存储 + LSM 上，IVF 的写放大更友好"。这是一个真实存在的架构约束，不是能力缺失。

---

## 9. 隔离与共享：把百万 Agent 塞进一张表

Agent 场景的存储难题不在容量，在**元数据**。100 万个 Agent 如果每人一张表，先崩溃的是 schema 缓存和 __all_table 系列内部表。

### 9.1 逻辑表：25 字节的命名空间前缀

```cpp
// src/share/logical_table/ob_logical_table_key_prefix.h:15-25
// [namespace_id(8B)] + [logical_table_id(8B)] + [index_seq(8B)] + [aux_type(1B)]
static const int64_t OB_LOGICAL_TABLE_KEY_PREFIX_LEN =
    3 * sizeof(uint64_t) + sizeof(uint8_t);  // 25

struct ObLogicalTableKeyPrefix
{
  uint64_t namespace_id_;
  uint64_t logical_table_id_;
  uint64_t index_seq_;
  ObLogicalTableAuxType aux_type_;
  int encode(char *buf, const int64_t buf_len, int64_t &pos) const;
  int decode(const char *buf, const int64_t data_len, int64_t &pos);
};
```

**所有 Namespace 共用一张物理 KV 表（`kv_data_table`），靠 25 字节前缀区分。** 索引也一样——`index_seq` 区分是哪个逻辑索引，`aux_type` 区分主表/索引等辅助类型。

查询改写就是把逻辑范围翻译成物理范围：

```cpp
// src/share/logical_table/ob_logical_table_range_builder.h:42
static int convert_ranges(
    const uint64_t physical_ref_table_id,
    const ObLogicalTableKeyPrefix &prefix,
    const common::ObIArray<common::ObNewRange> &logical_ranges,   // 优化器生成的逻辑范围
    common::ObIAllocator &allocator,
    common::ObIArray<common::ObNewRange> &physical_ranges);        // 输出：单列 BINARY 主键范围
```

这一步做得对不对，直接决定性能：如果前缀没进范围条件，优化器就会做全表扫。所以配套还有一套"谓词收集"逻辑（`ob_logical_table_define.h` 里 `is_logical_namespace_column`、收集 `namespace_id`/`ltable_id` 等值右值的那组函数），以及独立的 `INSERT` 目标 namespace 通道（注释特意说"避免 INSERT ... SELECT 误用源 namespace"）。

### 9.2 隔离不能只靠前缀，还要有配额

前缀解决的是"逻辑上不互相看见"，不解决"一个 namespace 写爆磁盘"。所以有 `ObNamespaceRUManager` 和 `ObNamespaceResourceLimit`（`src/share/logical_table/`）。这是"共享物理存储 + 独立资源计量"的标准组合，和云上多租户的思路一致。

### 9.3 Fork：和 link major 是同一个思想

Fork Database/Table 的官方描述是"基于 Copy-on-Write 共享基线、只记录增量"。代码里的关键一批是 MDS（多源数据）写入：

```cpp
// src/rootserver/fork_table/ob_fork_table_helper.h:47
static const int64_t BATCH_TABLET_CNT = 8192;

// Fork 多源日志写入：按 LS 聚合 batch 注册。
// SRC/FINISH 序列化 ObTabletForkStatusMdsArg；DEST 先序列化 data version，再序列化对应版本携带的数据。
static int register_fork_status_mds(...);
static int register_fork_dest_autoinc_mds(...);
```

`BATCH_TABLET_CNT = 8192` 说明 Fork 是**批量按 LS 注册**的，不是逐个 tablet 走 DDL。否则一个 5000 分区的表 Fork 一次要发 5000 次请求，秒级创建就不可能。

三个功能的共同点，值得单独画出来：

| 功能 | 共享的不可变部分 | 隔离的可变部分 |
|---|---|---|
| 多副本共享 major | 共享区的 major SSTable 宏块 | 各副本本地 mini/minor、cache |
| Fork Table | 基线的宏块（COW） | 分支自己的增量 |
| 逻辑表 | 同一张物理表 + Schema | 25 字节 namespace 前缀 |

**"共享不可变、隔离可变、用版本号切分"**——这一条原则在三个尺度上重复了三次。这是我认为 OceanSeek 最值得学的地方：不是某个具体算法，而是这层"哪部分该共享"的判断。

---

## 10. 代价与边界

好的架构文不该只有优点。这一节全部是"用它会疼的地方"，并且尽量对应到代码机制。

### 10.1 冷读尾延迟

三级缓存只对"第二次访问"有效。第一次访问的延迟 = 对象存储 RTT + 2MB 传输。这意味着：

- 新上线的库、刚 major 完的表、刚切主的节点，p99 会明显变差；
- 唯一缓解手段是 prewarm，而 prewarm 本身要消耗带宽：缓存工作水位被压在 `SS_LIMIT_PREWARM_SHRINK_PCT = 90`（注释写明 `work_limit = limit * 90%`），剩下 10% 是留给预热的余量。

**这不是 bug，是架构选择。** 能接受的前提是：你的负载是"热点集中"的。如果负载是均匀随机的全表扫描（比如对数仓做全量重算），对象存储的带宽会先饱和。

### 10.2 跨 AZ 带宽账

共享存储把"副本间网络流量"换成了"对象存储流量"。这两者价格和瓶颈点不同：

- 副本间复制走内网，通常免费/高带宽；
- 对象存储流量在云上通常要单独计费（尤其跨 AZ 读）。

所以"算力成本降 66%"这句话，**必须和对象存储的 IO 账单一起算**。单副本计算省的是 CPU 和内存，对象存储那边会多出读取量。什么时候划算？取决于缓存命中率——命中率高，对象存储读得少，净省；命中率低，省下的算力钱会填进 IO 账单。

### 10.3 单副本的 RTO 是分钟级

官方表里写得很实在：单副本集群节点故障后"需等待新的计算节点拉起"，RTO 分钟级；两副本 RTO < 8s。注意 RPO=0 是成立的（日志在日志层），**丢的只是可用性和缓存**。

这在 OLTP 场景是不能接受的（分钟级不可用约等于事故），在 Agent/备份/分析场景可以接受。所以"单副本"不是一个通用最优解，是一个**场景解**。

### 10.4 索引与 LSM 耦合的约束

如 8.6 所述，把向量索引塞进 SSTable 的代价是：索引的物理重写粒度受 LSM 层级控制。这在下面两种情况下会难受：

- 向量频繁 upsert（每次更新都可能触发索引段重写）；
- 需要图结构（HNSW）的召回质量，而这类结构在 LSM 上维护成本高。

### 10.5 什么时候不该用它

| 场景 | 判断 | 原因 |
|---|---|---|
| 纯 OLTP 核心交易，7×24 | 谨慎 | 单副本 RTO 分钟级；两副本则成本优势减半 |
| 数据量小（< 1TB）、延迟敏感 | 不必要 | 三层解耦的复杂度换不到成本收益，本地盘更简单 |
| 极端均匀随机扫描 | 谨慎 | 缓存命中率低，对象存储带宽成瓶颈 |
| 需要跨云/跨区域强一致读写 | 需评估 | 对象存储跨区延迟不可控 |
| Agent 记忆 / RAG / 多模态归档 | **合适** | 数据量大、访问不均、需要多模检索与隔离 |
| 需要秒级数据沙箱做实验 | **合适** | Fork + COW 是刚需且难自建 |

### 10.6 与同类方案的定位对比

| 方案 | 持久化层 | 日志/复制 | 向量索引位置 | 主要取舍 |
|---|---|---|---|---|
| **OceanSeek** | 对象存储 | 独立 LogService（Paxos） | 库内 SSTable | 单副本计算 + 高压缩；代价是冷读与 RTO |
| Snowflake 类 | 对象存储 | 元数据服务 + 微分区 | 无（需外挂） | 分析强、事务弱 |
| Neon 类（PG + pageserver） | 对象存储 | Safekeeper + WAL | 无（依赖 PG 扩展） | 兼容 PG 生态；页面级 WAL 传输 |
| Databricks Lakebase 类 | 对象存储 + 页服务 | WAL 卸载 | 依赖 PG 扩展 | 兼容性优先，性能折中 |
| Lakehouse 表格式（Iceberg/Lance） | 对象存储 | 无事务日志 | 独立索引文件 | 开放但缺事务与统一缓存 |
| TiDB + TiFlash | 本地盘多副本 | Raft | 外挂向量库 | 成熟；存储成本随副本数线性增长 |

> 🤔 **Think About**：这张表最重要的不是谁更好，而是**"日志放哪里"这一列决定了 RTO 上限**。OceanSeek 把日志独立成服务，换来计算层无状态；Neon 把 WAL 落到 Safekeeper，换来页面级恢复；很多湖仓格式干脆没有事务日志，换来开放但放弃秒级恢复。选型时先问"我能接受多长的 RTO"，答案会直接砍掉一半选项。

---

## 11. 七条可迁移的设计原则

抛开 OceanSeek 本身，这套代码里能拿走的判断有七条：

1. **先决定"谁是不可变的那一份"**。多副本共享 major、Fork 共享基线、逻辑表共享物理表——三个尺度同一个问题。找不到不可变基线，就一定会 N 倍放大。
2. **把 IO 单位和压缩单位分开**。2MB 宏块是 IO 单位（对齐对象存储），≤256KB 微块是编码/索引单位（对齐 CPU cache 和访问粒度）。合成一个粒度，必然两头不讨好。
3. **缓存粒度要比 IO 粒度细一个数量级**。宏块 2MB、微块缓存 ≤128KB，正是为了让"读 4KB"不必付 2MB。
4. **不要用 LRU 伺候混合负载**。点的热点 + 面的扫描同时存在时，ARC 这类自适应算法值得那点复杂度。
5. **在线自适应比固定参数值钱**。`ObMicroBlockAdaptiveSplitter` 只做了一件小事——用上一批的压缩比预测这一批——但它让同一套代码在 OLTP 和 OLAP 数据上都不至于离谱。
6. **删除策略要留审计**。mark-sweep 把 del/kept 决策落成诊断文件，成本很低，排障时价值极高。
7. **索引跟数据同生共死**。只要索引是另一种 SSTable，它就自动获得缓存、快照、GC、压缩；一旦索引独立成系统，上面每一样都要重做一遍，且跨系统事务永远补不回来。

---

## 12. 代码索引

按"想读哪一块"来查，而不是按目录顺序。

| 想了解 | 从这里开始 | 关键文件 |
|---|---|---|
| 整体架构与新人路线 | `docs/architecture_design/storage/quickstart-for-newcomers.md` | 683 行，Phase 1 宏观 / Phase 2 ss 内部 |
| 对象存储目录与 key 设计 | `docs/architecture_design/storage/directory-structure.md` | 563 行，对象类型 0–41 全表 |
| 对象类型枚举与路径格式化 | `src/storage/blocksstable/ob_storage_object_type.{h,cpp}` | `write_strategy()` 位掩码在 `.cpp:441-447` |
| 宏块/微块写 | `src/storage/blocksstable/ob_macro_block_writer.cpp` | 自适应切分 `:338-398` |
| 列编码选择 | `src/storage/blocksstable/encoding/ob_micro_block_encoder.cpp` | `choose_encoder()` `:1621` |
| 编码类型定义 | `src/storage/blocksstable/ob_block_sstable_struct.h` | `ObColumnHeader` `:194-219` |
| 共享存储 IO 门面 | `src/storage/shared_storage/ob_ss_reader_writer.{h,cpp}` | 读写在 `:90` 起 |
| 微块缓存（ARC） | `src/storage/shared_storage/ob_ss_micro_cache.h` + `micro_cache/ob_ss_micro_cache_define.h` | ARC 常量 `:135-145` |
| 宏块缓存 | `src/storage/shared_storage/macro_cache/ob_ss_macro_cache_mgr.h` | `:352` 起 |
| 预热 | `src/storage/shared_storage/prewarm/` | `ObSSBasePrewarmer` / `ObPrewarmParallelismController` |
| 冷热策略 | `src/storage/shared_storage/storage_cache_policy/` | `ob_storage_cache_common.h:99` |
| 共享合并 link | `src/storage/compaction_v2/ob_ss_link_major_task.cpp` | `:22` `process()`，`:61` `find_target_major_` |
| 合并调度 | `src/storage/compaction_v2/ob_ss_schedule_tablet_func.h` | `:16` 两种构造（MediumLoop / SSWindowLoop） |
| 单写者租约 | `src/storage/incremental/ob_sswriter_service.h` | `:126` 类，`:149` `check_lease` |
| 增量 SSTable 上传 | `src/storage/incremental/ob_ls_inc_sstable_uploader.h` | `IncSSTUploadInfo` |
| 远端 GC | `src/storage/ss_garbage_collector/` | `ObSSGCService` / `ObSSGCTaskRunner` |
| 本地配额 | `src/storage/shared_storage/ob_disk_space_limiter.h` | `:18` 配额树 |
| 向量索引 SSTable | `src/storage/blocksstable/vector_index/ob_ivf_sstable_struct.h` | `ObIvfSSTableMeta` `:107` |
| DiskBBQ | `src/storage/blocksstable/vector_index/ob_disk_bbq_algorithm.h` | `:34` 类，`:74` `use_flat_centroid` |
| 量化（RaBitQ） | `src/share/vector_index/quantization/` | `ob_rabitq_quantizer.cpp:700`、`ob_fht_kac_rotator.h:21` |
| 倒排索引 | `src/storage/blocksstable/async_index/` | `ob_inv_idx_micro_block_writer.cpp` |
| 逻辑表 | `src/share/logical_table/` | `ob_logical_table_key_prefix.h:20`、`ob_logical_table_range_builder.h:42` |
| Fork | `src/rootserver/fork_table/` | `ob_fork_table_helper.h:47`（`BATCH_TABLET_CNT=8192`） |
| LOB 落对象存储 | `src/storage/lob/store/ob_lob_outtable_io.h` | `async_write` / `replay_object` |
| 编译形态 | `cmake/Env.cmake`、`build.sh` | `:53-54` 共享存储/日志服务开关 |

---

## 13. 参考资料

官方与一手材料：

- [oceanbase/oceanseek（GitHub 仓库）](https://github.com/oceanbase/oceanseek)——本文主要依据，代码基线 `master@5584380`。
- [OceanSeek 文档中心](https://www.oceanbase.com/docs/oceanseek)——系统架构、核心特性、与 OceanBase AI 数据库的差异等页面。
- [OceanSeek 系统架构](https://www.oceanbase.com/docs/common-oceanseek-1000000007251078)——三层解耦、单副本/两副本优缺点与适用场景（本文第 2 节表格的直接来源）。
- [OceanSeek 核心特性](https://www.oceanbase.com/docs/common-oceanseek-1000000007251076)——五层隔离、LOB 三形态、冷热分层。
- [快速体验 OceanSeek](https://open.oceanbase.com/oceanseek-quickstart)——Docker Compose / Helm 部署前置条件（需 S3 兼容对象存储与数据桶、日志桶）。

社区解读（截至目前公开可检索的数量很少，这也说明源码级分析仍有空间）：

- 智东西《刚刚，蚂蚁 OceanBase 推湖库一体 AI 数据平台，开源 AI 数据库 OceanSeek》，[新浪转载](https://news.sina.cn/ai/2026-11-24/detail-inizvkme7786513.d.html?vt=4)——发布会现场报道。文中 OceanLake 的对比数字（如亿级向量吞吐约为 Elasticsearch 9.4.2 的 17.3 倍、TPC-DS 100T 数据分支创建 1.345 秒）均为**厂商侧测评口径**，本文未做独立验证，也未用于支撑任何架构结论。
- 知乎《OB 刚开源的 OceanSeek 是什么？》——[原文链接](https://zhuanlan.zhihu.com/p/2109295549878907867)。该文因反爬未能完整读取，仅可见摘要提及"编译开关"这一分析角度（本文第 1 节采用了同一路径，但结论基于仓库内 `cmake/Env.cmake` 与 `build.sh` 的实地核对）。

> 说明：本文的技术判断均可在仓库代码中定位到 `file:line`；凡属推断（例如 ARC 选型与混合负载的关系、写放大模型的量化假设）已在正文中标注为分析而非代码事实。
