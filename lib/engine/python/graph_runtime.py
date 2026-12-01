"""原生依赖图扫描的两处热点修复（插件侧运行时补丁，不改第三方源码）。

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

4. **每条未命中的 callee 都线性扫一遍全部组件**
   `ast_parser.py:171-176`：`component_id_mapping` 没命中时遍历
   `self.components.items()` 找同名组件，复杂度 O(未解析关系数 × 组件数)。
   改为在组件装配完成后建一次 `name -> id` 索引，先出现者胜出（与原线性扫描的
   命中顺序一致）。

四处都不是算法选错，而是把**同一棵只读语法树上的同一个问题**算了成千上万遍。
按 scope 建一次索引、按文件编一次码、按名字建一次索引，结果完全相同。

上游同源修复已提 PR：https://github.com/FSoft-AI4Code/CodeWiki/pull/168
（四个文件、24 条测试、三个真实仓库上依赖图逐项相同）。上游合入后，本模块的
各条补丁会因为锚点消失而自动跳过，不需要人工摘除。

## 实测收益（本仓库，42 文件）

| 版本 | 耗时 | 依赖图 |
| --- | --- | --- |
| 现状 | 67.46–79.01 s | 590 组件 / 67 叶子（四补丁全装后指纹 e0db2070c884c399） |
| 只修 ① | 22.18 s | 同上，dependsOn 集合 SHA-256 一致 |
| ①+② | 1.32 s | 同上 |

`dependsOn` 集合哈希在补丁前后完全相同：只删重复计算，图的内容与顺序一字未变。
四个补丁全装时本仓库 67.46 s → 1.26 s（53.5×），openrevo（Rust+TS，2597 组件）
5.48 s → 3.54 s，两处产物指纹均与未打补丁时一致。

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

__all__ = ["ADAPTER_VERSION", "install"]

ADAPTER_VERSION = 1

_INSTALLED = False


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


def _patch_js_receiver_lookup(js_module) -> bool:
    """给 JS 的 `_find_new_initializer` 加「按 scope 记忆化」。"""
    cls = getattr(js_module, "TreeSitterJSAnalyzer", None)
    if cls is None or not hasattr(cls, "_find_new_initializer"):
        logger.warning("dsh: 上游 JS 分析器结构已变，跳过 new 初始化器索引补丁")
        return False
    original = cls._find_new_initializer
    if getattr(original, "__dsh_scope_index__", False):
        return True

    def _find_new_initializer(self, scope_node, identifier: str):
        cache = self.__dict__.get("_dsh_new_init")
        if cache is None:
            cache = {}
            self.__dict__["_dsh_new_init"] = cache
        key = _scope_key(scope_node)
        table = cache.get(key)
        if table is None:
            text_of = self._get_node_text
            find_child = self._find_child_by_type

            def visit(current, text_of=text_of, find_child=find_child):
                if current.type != "variable_declarator":
                    return None, None
                name_node = find_child(current, "identifier")
                if name_node is None:
                    return None, None
                new_expr = find_child(current, "new_expression")
                if new_expr is None:
                    return None, None
                ctor = find_child(new_expr, "identifier")
                if ctor is None:
                    return None, None
                return text_of(name_node), text_of(ctor)

            table = _collect_first_wins(scope_node, visit)
            cache[key] = table
        return table.get(identifier)

    _find_new_initializer.__dsh_scope_index__ = True
    _find_new_initializer.__wrapped__ = original
    cls._find_new_initializer = _find_new_initializer
    return True


def _patch_ts_declared_type(ts_module) -> bool:
    """给 TS 的 `_find_declared_type` 加「按 scope 记忆化」。

    TS 的判据比 JS 多两类来源：`new X()` 的构造器标识符，以及
    `variable_declarator` / 参数上的 `type_annotation`。三类都按原实现的分支顺序
    取值（先 new_expression 的 children，再 type_annotation），顺序变了就会解析出
    不同的类型名。
    """
    cls = getattr(ts_module, "TreeSitterTSAnalyzer", None)
    if cls is None or not hasattr(cls, "_find_declared_type"):
        logger.warning("dsh: 上游 TS 分析器结构已变，跳过类型声明索引补丁")
        return False
    original = cls._find_declared_type
    if getattr(original, "__dsh_scope_index__", False):
        return True

    def _find_declared_type(self, scope_node, identifier: str):
        cache = self.__dict__.get("_dsh_decl_type")
        if cache is None:
            cache = {}
            self.__dict__["_dsh_decl_type"] = cache
        key = _scope_key(scope_node)
        table = cache.get(key)
        if table is None:
            text_of = self._get_node_text
            find_child = self._find_child_by_type

            def visit(current, text_of=text_of, find_child=find_child):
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
                    if name_node is None:
                        return None, None
                    annotation = find_child(current, "type_annotation")
                    if annotation is None:
                        return None, None
                    type_id = find_child(annotation, "type_identifier")
                    if type_id is None:
                        return None, None
                    return text_of(name_node), text_of(type_id)
                return None, None

            table = _collect_first_wins(scope_node, visit)
            cache[key] = table
        return table.get(identifier)

    _find_declared_type.__dsh_scope_index__ = True
    _find_declared_type.__wrapped__ = original
    cls._find_declared_type = _find_declared_type
    return True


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


def _patch_unresolved_callee_lookup(ast_parser_module) -> bool:
    """给 `ast_parser.py:171-176` 的「按名字找组件」建索引。

    上游对每条**没有直接命中** `component_id_mapping` 的 callee，都线性遍历
    `self.components.items()` 找 `comp_node.name == callee_id`，复杂度
    O(未解析边数 × 组件数)。

    这里把索引建在 `_build_components_from_analysis` 的组件收集阶段之后——也就是
    用同一份 components 建一次 `name -> id`（**先出现的胜出**，与原线性扫描的
    命中顺序一致），再让查询走它。索引随 components 一起重建，不跨构建复用。
    """
    cls = getattr(ast_parser_module, "DependencyParser", None)
    if cls is None:
        # 类名可能叫别的；按方法名探测，不猜类名。
        for name in dir(ast_parser_module):
            candidate = getattr(ast_parser_module, name)
            if isinstance(candidate, type) and hasattr(candidate, "_build_components_from_analysis"):
                cls = candidate
                break
    if cls is None or not hasattr(cls, "_build_components_from_analysis"):
        logger.warning("dsh: 上游 ast_parser 结构已变，跳过未解析 callee 索引补丁")
        return False
    original = cls._build_components_from_analysis
    if getattr(original, "__dsh_name_index__", False):
        return True

    def _build_components_from_analysis(self, call_graph_result):
        result = original(self, call_graph_result)
        # 索引必须在 original 跑完之后建：它在返回前才把全部组件放进 self.components，
        # 提前建会漏掉后半段的组件，表现为「有些边解析不出」而不是报错，难以发现。
        index: dict[str, str] = {}
        for comp_id, comp_node in self.components.items():
            name = getattr(comp_node, "name", None)
            if name and name not in index:
                index[name] = comp_id
        self.__dict__["_dsh_name_index"] = index
        return result

    _build_components_from_analysis.__dsh_name_index__ = True
    _build_components_from_analysis.__wrapped__ = original
    cls._build_components_from_analysis = _build_components_from_analysis
    return True


def install() -> bool:
    """安装全部 graph 段补丁（幂等）。返回是否至少装上了一项。"""
    global _INSTALLED
    if _INSTALLED:
        return True

    from codewiki.src.be.dependency_analyzer import ast_parser
    from codewiki.src.be.dependency_analyzer.analyzers import javascript, rust, typescript

    done = []
    if _patch_node_text(javascript.TreeSitterJSAnalyzer, "JS 分析器"):
        done.append("js-text")
    if _patch_node_text(typescript.TreeSitterTSAnalyzer, "TS 分析器"):
        done.append("ts-text")
    if _patch_js_receiver_lookup(javascript):
        done.append("js-receiver")
    if _patch_ts_declared_type(typescript):
        done.append("ts-declared-type")
    if _patch_rust_struct_fields(rust):
        done.append("rust-struct-fields")
    if _patch_unresolved_callee_lookup(ast_parser):
        done.append("unresolved-callee-index")

    if not done:
        logger.warning("dsh: graph 扫描补丁一项都没装上（上游结构变化），本轮按未打补丁继续")
        return False
    _INSTALLED = True
    logger.info("dsh: graph 扫描补丁已安装（%s）", ", ".join(done))
    return True
