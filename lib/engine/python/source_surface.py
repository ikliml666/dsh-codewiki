"""「什么算这个项目的源码」——依赖分析的排除清单，唯一定义处。

## 为什么单独成模块

这套判断原先长在 `entry.py` 里。`entry.py` 是**协议入口**：它在模块顶层就把
`sys.stdout` 换成只允许协议帧的守卫（见该文件第 141 行附近），因为上游 codewiki 的
`branding.py` / `generate.py` 会往 stdout 打横幅，那会污染 DSH 与引擎之间的流。

后果是：任何 ``from entry import source_exclude_patterns`` 的调用方，import 的一瞬间
自己的 stdout 也被换掉了。探针脚本就踩了这个坑——它们 ``print(json)`` 的输出全进了
stderr，父进程一个字节都读不到，表现为「构建没有输出 JSON」。

把「源码分析面」放到这里，两件事就解耦了：需要这套规则的探针可以安全 import，
而协议守卫仍然只作用于真正的入口。
"""
from __future__ import annotations

import subprocess
from pathlib import Path


# 本插件自己的 wiki 产物：每轮编译都会改写它们，所以**不能**被当成源码。
WIKI_PRODUCT_PATTERNS = (".codewiki", "CodeWiki.md")

# 仓库内 vendor 的第三方源码（见各目录的 FORK.md）。
#
# 与 wiki 产物同理，但原因不同：这些不是本仓库的源码，而是我们**依赖**的第三方
# 源码的副本。它们被提交进仓库（这样克隆即可复现、升级可审计），但让引擎去分析
# 它们会把依赖当成架构的一部分——图里冒出成百个与项目无关的组件，聚类与叶子判定
# 被稀释，编译预算被吃光。0.16.3 那次 45 分钟零产出（见 dangling_gitlink_patterns
# 的 docstring）是同一个失效模式的另一条来路。
#
# 它们必须是 **tracked 且不是 gitlink**，所以两边的既有排除都盖不住：
# `use_gitignore=True` 只管未跟踪文件，dangling_gitlink_patterns 只管 mode 160000。
# 新的 vendor 目录要加进这里。
VENDOR_PATTERNS = ("vendor",)


def dangling_gitlink_patterns(repo_path):
    """找出「被提交进索引、但没有 .gitmodules 登记」的嵌套仓库（孤立 gitlink）。

    为什么必须排除：这类条目在索引里是 mode 160000，指向**另一个仓库**的 commit。
    它不是本仓库的源码——连 `git checkout` 都不会恢复内容，克隆本仓库的人拿到的
    只是那条指针。但它又**是 tracked**，所以 `use_gitignore=True` 对它无效
    （gitignore 只管未跟踪文件），引擎会把那个嵌套仓库整个当成源码分析。

    实测代价（0.16.3 现场）：本仓库里 `.probe-fsoft/src` 是一次探针克隆误提交的
    gitlink，18MB / 186 个文件进了分析面。引擎为它建图、聚类、判定叶子节点，
    stderr 刷出成片 `Skipping invalid leaf node '.probe-fsoft/src/...' - not found
    in components`，最终在 45 分钟引擎超时上限上被进程树终止——整轮编译零产出。
    而本仓库真正的源码只有 7 个 .py。

    正规 submodule（.gitmodules 里有登记）**不排除**：那种内容是项目架构的一部分，
    改变它的既有语义不在本次缺陷范围内。这里只收「没有 .gitmodules 就永远 checkout
    不出来」的孤立指针。

    返回相对路径列表（如 ``['.probe-fsoft/src']``）；读不到索引时返回空列表——
    排除是优化，不是编译的前置条件，绝不能因为它失败而让整轮编译挂掉。
    """
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_path), "ls-files", "--stage", "-z"],
            capture_output=True,
            text=True,
            timeout=30,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
        )
    except Exception:  # noqa: BLE001 — 非 git 仓库 / git 缺失 / 超时：不影响编译
        return []
    if proc.returncode != 0:
        return []

    gitlinks = []
    for entry in (proc.stdout or "").split("\0"):
        if not entry.startswith("160000 "):
            continue
        # 格式："160000 <sha> <stage>\t<path>"
        _, _, path = entry.partition("\t")
        path = path.strip()
        if path:
            gitlinks.append(path.replace("\\", "/"))
    if not gitlinks:
        return []

    registered = _gitmodules_paths(repo_path)
    return [p for p in gitlinks if p not in registered]


def _gitmodules_paths(repo_path):
    """`.gitmodules` 里登记的 submodule 路径集合（没有该文件就是空集）。"""
    try:
        text = (Path(repo_path) / ".gitmodules").read_text(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001 — 没有 .gitmodules / 不可读都算「没有登记」
        return set()
    paths = set()
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped.startswith("path"):
            continue
        _, _, value = stripped.partition("=")
        value = value.strip().replace("\\", "/")
        if value:
            paths.add(value)
    return paths


def source_exclude_patterns(repo_path=None):
    """给 FSoft 依赖分析的排除清单：把非源码的东西挡在源码之外。

    返回新列表而不是共享模块级常量：调用方（RepoAnalyzer）会把 default 与 user
    两组模式合并进自己的字段，共享同一个 list 会让两处互相污染。

    ``repo_path`` 省略时只返回 wiki 产物模式（保持调用方兼容）；给了仓库路径就
    额外排除孤立 gitlink（见 ``dangling_gitlink_patterns``）。
    """
    patterns = list(WIKI_PRODUCT_PATTERNS)
    patterns.extend(VENDOR_PATTERNS)
    if repo_path is not None:
        patterns.extend(dangling_gitlink_patterns(repo_path))
    return patterns
