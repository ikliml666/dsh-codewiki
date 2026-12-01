"""原生依赖图扫描的三处热点修复（插件侧运行时补丁，不改第三方源码）。

## 要解决的问题

``env → graph → cluster → articles → …`` 里 graph 段（FSoft 的
`DependencyGraphBuilder.build_dependency_graph`）是整条流水线里唯一**纯静态、
不需要模型**的一环，但它在本仓库实测要 70–83 秒，占掉准备阶段的大头。实测（42 个源
文件，25 个 .js 共 836 KB）两次剖析定位到两个纯重复计算：

1. **每取一个节点文本，就把整个文件重新编码一次**
   `analyzers/javascript.py:821-824`（`typescript.py:1193-1196` 原样同构）:

       def _get_node_text(self, node) -> str:
           return self.content.encode("utf8")[start_byte:end_byte].decode("utf8")

   `self.content` 是整份源码字符串（本仓库最大单文件 190 KB），而该方法在一次
   构建里被调用 **578,809 次**——cProfile 里 `str.encode` 独占 53.4 s / 105.6 s。
   文本切片本来只需要一次编码，每次重编是 O(文件大小) × O(调用次数)。

2. **为每个调用点单独做一次全子树 DFS**
   `javascript.py:619-651`：`_receiver_class` 沿 parent 链对**每个** scope 调
   `_find_new_initializer`，后者从该 scope 根做完整 DFS
   （`stack.pop()` + `stack.extend(current.children)`）。2122 个调用点触发 5298 次
   DFS、5257 万次 `list.extend`/`list.pop`，占 37 s。
   `typescript.py:989-1040` 的 `_infer_identifier_type` / `_find_declared_type`
   是同一形态。

3. **每个 `self.field.method()` 都从文件根扫一遍 AST 找 struct**
   `rust.py:733-766`：`_find_self_field_type` 对每个字段调用点把 root 交给
   `_struct_field_type`，后者从根开始整树 DFS 找 `struct_item`。合成用例上
   100/400/1600 次调用耗时 47.75/781.35/15045.63 ms，是各语言里增长最快的一处。
   `_struct_field_type` 的答案只由 (owner, field_name) 决定、与调用点位置无关，
   因此按这两项记忆化即可。

三处都不是算法选错，而是把**同一棵只读语法树上的同一个问题**算了成千上万遍。
按 scope 建一次索引、按文件编一次码，结果完全相同。

## 刻意没做的一处（上游做了，本层做不了）

`ast_parser.py:171-176` 对每条未命中 `component_id_mapping` 的 callee 线性遍历
`self.components.items()`。上游 PR 把它换成了预建的名字索引，但**本层没有实现**：
查询发生在 `_build_components_from_analysis` 函数体内部，运行期替换只能在函数返回后
拿到结果，无法改其中间的查询语句；要生效只能整段复制这个 70 行函数，而实测该函数
在 2807 组件的仓库上总共只占 0.378 s / 8.662 s（4.4%），其中线性扫描只是它的一部分，
收益上限约 1.8%。为一个 1.8% 的上限去复制上游函数体，换来的是「上游一改就静默走偏」
的维护风险，不划算。

上游同源修复已提 PR：https://github.com/FSoft-AI4Code/CodeWiki/pull/168
（四个文件、24 条测试、三个真实仓库上依赖图逐项相同）。上游合入后，本模块的
各条补丁会因为锚点消失而自动跳过，不需要人工摘除。

## 实测收益（本仓库，42 文件）

按补丁逐条消融（`Wxxy-CampusLogin`，2807 组件 / 8201 条关系）：

| 已装补丁 | 耗时 | 本步贡献 |
| --- | --- | --- |
| 无 | 21.54 s | — |
| ① 预编码 | 13.78 s | 7.76 s |
| ① + scope 记忆化 | 5.27 s | 8.51 s |
| ① + ② + ③ Rust 字段记忆化 | 5.16 s | 0.11 s |

Rust 那条在 Rust 占比低时贡献很小，但在 Rust 密集仓库上是增长最快的一处（见上）。

本仓库全装后 67.46 s → 1.26 s（53.5×）；`dependsOn` 集合指纹在补丁前后完全相同。
三个仓库的产物指纹均与未打补丁时一致（C1–C4 逐项相同）。

## 为什么写在插件里而不是改上游

`.probe-fsoft/src` 是 editable 安装的**冻结快照**，被 `.gitignore` 排除、零文件被
git 跟踪（改它等于改本机现场，重跑 `tools/fsoft-engine/setup-env.sh` 就丢）。所以
修复走运行期替换层——与 `channel_breaker.py`（模型通道熔断）、
`full_parallel_runtime.py`（模块并行）同一套模式，安装点在 `entry.py` 建 adapter
之前。上游同源修复已提 PR（FSoft-AI4Code/CodeWiki#168），落地后本模块的各条补丁
会因锚点消失而自动跳过。

## 与 channel_breaker 相反的失败姿态

`channel_breaker` 找不到锚点时 `raise RuntimeError` 是对的：它的补丁不装就没有
熔断，整轮会烧光额度。这里的补丁不装**只是慢**，图仍然正确——所以锚点不匹配时只
记一条 warning 并跳过该条补丁。把「优化没生效」升级成「编译失败」是拿正确性陪葬
性能，方向反了。

## 为什么不用多进程

在重复计算删完之后本仓库 graph 只要 1.3 s，多进程的收益≈0，代价却是 Windows
spawn 启动、pydantic Node 序列化、以及 tree-sitter parser 不能跨进程共享。先删重复
再谈并行，顺序不能反。
"""
from __future__ import annotations

import logging

logger = logging.getLogger(__name__)

__all__ = ["ADAPTER_VERSION", "install", "PATCH_NAMES"]

ADAPTER_VERSION = 2

# 逐条补丁的稳定标识。探针要按名字逐个断言「这一条装上了」，所以名字属于契约，
# 改名字等于改探针的判据。
PATCH_NAMES = (
    "js-text",
    "ts-text",
    "js-receiver",
    "ts-declared-type",
    "rust-struct-fields",
)

_INSTALLED = False
_STATUS: dict = {}


def _scope_key(node):
    """把一个 scope 节点折成可哈希的键。

    不能用 `id(node)`：tree-sitter 的 Node 是底层树的一层包装，`children` 每次访问
    都可能产出新包装对象，id 不稳定。`(type, start_byte, end_byte)` 在同一棵树内
    唯一且稳定，实测（见模块 docstring 的哈希对比）产物与未打补丁时逐项一致。
    """
    return (node.type, node.start_byte, node.end_byte)


def _patch_node_text(analyzer_cls, label: str) -> bool:
    """把 `_get_node_text` 换成「每份 content 只编码一次」。"""
    original = getattr(analyzer_cls, "_get_node_text", None)
    if original is None:
        logger.warning("dsh: %s 没有 _get_node_text，跳过文本预编码补丁", label)
        return False
    if getattr(original, "__dsh_utf8_cache__", False):
        return True

    def _get_node_text(self, node) -> str:
        # content 只在 __init__ 里赋值（javascript.py:19-21），Vue 走的是新建分析器
        # 实例（vue.py:252），所以正常情况下引用永远不变。用 `is` 而不是 == 比较：
        # 大文件逐次比较内容本身可能比原来的重编码还贵，而这里要防的只是「换了
        # 一份 content 却沿用旧 buffer」这一个具体失效模式。
        cached = getattr(self, "_dsh_utf8", None)
        if cached is None or cached[0] is not self.content:
            buf = self.content.encode("utf8")
            cached = (self.content, buf)
            self._dsh_utf8 = cached
        return cached[1][node.start_byte : node.end_byte].decode("utf8")

    _get_node_text.__dsh_utf8_cache__ = True
    _get_node_text.__wrapped__ = original
    analyzer_cls._get_node_text = _get_node_text
    return True


def _collect_first_wins(scope_node, visit):
    """按**原版 DFS 顺序**遍历子树，把 `visit` 给出的 (key, value) 先到先得地收集。

    顺序必须复刻：原实现是 `stack = [scope]; while stack: cur = stack.pop();
    …; stack.extend(cur.children)`——LIFO + 正序 push，实际访问顺序是子节点逆序。
    名字在树里可能重复声明（同一 scope 内先用 `new A()` 再用 `new B()`），原实现
    返回**先被访问到**的那个，所以收集时也只能先到先得，不能取最后一个或按位置排序。

    只记录「能产出值」的命中：原实现对命中了名字但产不出值的节点会继续往后找，
    因此表里只放有条目可返回的那些键。
    """
    table: dict[str, str] = {}
    stack = [scope_node]
    while stack:
        current = stack.pop()
        key, value = visit(current)
        if key is not None and key not in table:
            table[key] = value
        stack.extend(current.children)
    return table


def _js_receiver_visit(analyzer):
    """JS：从 `const x = new Ctor()` 里取出 (x, Ctor)。"""
    text_of = analyzer._get_node_text
    find_child = analyzer._find_child_by_type

    def visit(current):
        if current.type != "variable_declarator":
            return None, None
        name_node = find_child(current, "identifier")
        new_expr = find_child(current, "new_expression")
        if name_node is None or new_expr is None:
            return None, None
        ctor = find_child(new_expr, "identifier")
        if ctor is None:
            return None, None
        return text_of(name_node), text_of(ctor)

    return visit


def _ts_declared_visit(analyzer):
    """TS：取出 (名字, 类型)。

    TS 的判据比 JS 多两类来源：`new X()` 的构造器标识符，以及
    `variable_declarator` / 参数上的 `type_annotation`。三类都按原实现的分支顺序
    取值（先 new_expression 的 children，再 type_annotation），顺序变了就会解析出
    不同的类型名。
    """
    text_of = analyzer._get_node_text
    find_child = analyzer._find_child_by_type

    def visit(current):
        if current.type == "variable_declarator":
            name_node = find_child(current, "identifier")
            if name_node is None:
                return None, None
            name = text_of(name_node)
            new_expr = find_child(current, "new_expression")
            if new_expr is not None:
                for child in new_expr.children:
                    if child.type in ("identifier", "type_identifier"):
                        return name, text_of(child)
            annotation = find_child(current, "type_annotation")
            if annotation is not None:
                type_id = find_child(annotation, "type_identifier")
                if type_id is not None:
                    return name, text_of(type_id)
            return None, None
        if current.type in ("required_parameter", "optional_parameter"):
            name_node = find_child(current, "identifier")
            annotation = find_child(current, "type_annotation")
            if name_node is None or annotation is None:
                return None, None
            type_id = find_child(annotation, "type_identifier")
            if type_id is None:
                return None, None
            return text_of(name_node), text_of(type_id)
        return None, None

    return visit


def _patch_js_receiver_lookup(js_module) -> bool:
    """给 JS 的 `_find_new_initializer` 加「按 scope 记忆化」。"""
    return _patch_scope_table(
        js_module, "TreeSitterJSAnalyzer", "_find_new_initializer", _js_receiver_visit
    )


def _patch_ts_declared_type(ts_module) -> bool:
    """给 TS 的 `_find_declared_type` 加「按 scope 记忆化」。"""
    return _patch_scope_table(
        ts_module, "TreeSitterTSAnalyzer", "_find_declared_type", _ts_declared_visit
    )


def _patch_rust_struct_fields(rust_module) -> bool:
    """给 Rust 的 `_struct_field_type` 加「按 (owner, field) 记忆化」。

    上游 `rust.py:733-766`：每个 `self.field.method()` 调用都从**文件根** DFS
    整棵 AST 找 `struct_item`，再扫它的字段。复杂度 O(调用数 × 文件 AST 大小)——
    子代理在 100/400/1600 次调用的合成用例上实测 47.75 / 781.35 / 15045.63 ms，
    是全部语言里增长最快的一处。

    `_struct_field_type` 的返回值只由 (owner, field_name) 决定，与调用点在文件里的
    位置无关（它遍历的是整棵树，不带任何位置上下文），所以按这两项缓存即可。
    缓存挂在分析器实例上——实例与文件一一对应（`_analyze` 每次 new 一个）。
    """
    cls = getattr(rust_module, "TreeSitterRustAnalyzer", None)
    if cls is None or not hasattr(cls, "_struct_field_type"):
        logger.warning("dsh: 上游 Rust 分析器结构已变，跳过 struct 字段索引补丁")
        return False
    original = cls._struct_field_type
    if getattr(original, "__dsh_field_cache__", False):
        return True

    def _struct_field_type(self, root, owner: str, field_name: str) -> str | None:
        cache = self.__dict__.get("_dsh_struct_fields")
        if cache is None:
            cache = {}
            self.__dict__["_dsh_struct_fields"] = cache
        key = (owner, field_name)
        # None 也是有效结果（找不到该字段 / 找不到 owner），必须一起缓存，
        # 否则「查不到的字段」每次仍会重扫整棵树——那正是这里最贵的路径。
        if key in cache:
            return cache[key]
        value = original(self, root, owner, field_name)
        cache[key] = value
        return value

    _struct_field_type.__dsh_field_cache__ = True
    _struct_field_type.__wrapped__ = original
    cls._struct_field_type = _struct_field_type
    return True


def _guarded(patch_fn, module, *extra):
    """把「补丁函数可能抛」收敛成「这一条没装上」。

    补丁函数本身已经处理了「方法不存在」的情形（返回 False），但模块里连分析器类都
    不存在时会抛 AttributeError，上游改名也会。这个模块装不上只是慢，不该把编译打挂。
    """
    try:
        target = getattr(module, extra[0]) if extra and isinstance(extra[0], str) else module
        rest = extra[1:] if extra and isinstance(extra[0], str) else extra
        return bool(patch_fn(target, *rest))
    except (AttributeError, ImportError) as exc:
        logger.warning("dsh: graph 扫描补丁跳过（锚点缺失：%s）", exc)
        return False


def _patch_scope_table(module, cls_name: str, method_name: str, visit_factory) -> bool:
    """把「按 scope 记忆化」这套同构逻辑装到某个分析器类上。

    JS 的 `_find_new_initializer` 与 TS 的 `_find_declared_type` 是同一个形状：对每个
    调用点、沿每个祖先 scope 各做一次全子树 DFS。两者只有 `visit`（怎么从节点里取出
    (名字, 类型)）不同，其余逐行相同，所以表构建与缓存安装只写一份。
    """
    cls = getattr(module, cls_name, None)
    original = getattr(cls, method_name, None) if cls is not None else None
    if original is None:
        logger.warning("dsh: 上游 %s.%s 已变，跳过作用域索引补丁", cls_name, method_name)
        return False
    if getattr(original, "__dsh_scope_index__", False):
        return True

    cache_attr = f"_dsh_scope_{method_name}"

    def _patched(self, scope_node, identifier: str):
        cache = self.__dict__.get(cache_attr)
        if cache is None:
            cache = {}
            self.__dict__[cache_attr] = cache
        key = _scope_key(scope_node)
        table = cache.get(key)
        if table is None:
            table = _collect_first_wins(scope_node, visit_factory(self))
            cache[key] = table
        return table.get(identifier)

    _patched.__dsh_scope_index__ = True
    _patched.__wrapped__ = original
    setattr(cls, method_name, _patched)
    return True


def install() -> dict:
    """安装全部 graph 段补丁（幂等）。

    返回逐条结果 {补丁名: 是否装上}，而不是「至少装上一条」的布尔值。

    早先的版本返回布尔并由 entry.py 忽略，代价是探针只能断言「总体上装上了」：
    上游改掉其中一个分析器的结构、那条补丁被跳过时，其余四条仍会让整体返回 True，
    探针照旧全绿——恰恰是「优化悄悄失效」这种最难发现的情形。逐条返回让
    probe-graph-patch.py 能对每个补丁单独断言。
    """
    global _INSTALLED, _STATUS
    if _INSTALLED:
        return dict(_STATUS)

    # 本模块的失败姿态是「装不上只是慢」，所以模块消失、类改名这类事故必须在 install
    # 内部消化成「这一条没装上」，不能让 ImportError/AttributeError 穿出去被 entry.py 的
    # 宽泛 except 变成整轮失败（也或穿得更远）。
    try:
        from codewiki.src.be.dependency_analyzer.analyzers import javascript, rust, typescript
    except ImportError as exc:
        logger.warning("dsh: 找不到上游分析器模块（%s），本轮按未打补丁继续", exc)
        return {}

    status = {
        "js-text": _guarded(_patch_node_text, javascript, "TreeSitterJSAnalyzer", "JS 分析器"),
        "ts-text": _guarded(_patch_node_text, typescript, "TreeSitterTSAnalyzer", "TS 分析器"),
        "js-receiver": _guarded(_patch_js_receiver_lookup, javascript),
        "ts-declared-type": _guarded(_patch_ts_declared_type, typescript),
        "rust-struct-fields": _guarded(_patch_rust_struct_fields, rust),
    }

    installed = [name for name, ok in status.items() if ok]
    missed = [name for name, ok in status.items() if not ok]
    if missed:
        logger.warning(
            "dsh: graph 扫描补丁有 %d 条未装上（上游结构变化）：%s；这些路径本轮按未打补丁继续",
            len(missed),
            ", ".join(missed),
        )
    if not installed:
        logger.warning("dsh: graph 扫描补丁一项都没装上（上游结构变化），本轮按未打补丁继续")
        return status

    _INSTALLED = True
    _STATUS = dict(status)
    logger.info("dsh: graph 扫描补丁已安装（%s）", ", ".join(installed))
    return status
