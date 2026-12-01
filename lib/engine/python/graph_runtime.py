"""原生依赖图扫描的热点修复（插件侧运行时补丁，不改第三方源码）。

## 要解决的问题

``env → graph → cluster → articles → …`` 里 graph 段（FSoft 的
`DependencyGraphBuilder.build_dependency_graph`）是整条流水线里唯一**纯静态、
不需要模型**的一环，但它在本仓库实测要 70 余秒，占掉准备阶段的大头。实测（本仓 23 个
.js 共 504 KB）两次剖析定位到重复计算：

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
   100/400/1600 次调用实测 28–32 / 697–727 / 13122–14247 ms（三次运行区间），
   是各语言里增长最快的一处。
   全语言实测数据见 docs/graph-scan-hotspots.md。
   `_struct_field_type` 的答案只由 (owner, field_name) 决定、与调用点位置无关，
   因此按这两项记忆化即可。

三处都不是算法选错，而是把**同一棵只读语法树上的同一个问题**算了成千上万遍。
按 scope 建一次索引、按文件编一次码，结果完全相同。

## 刻意没做的一处（上游做了，本层做不了）

`ast_parser.py:171-176` 对每条未命中 `component_id_mapping` 的 callee 线性遍历
`self.components.items()`。这是个真实的 `O(未解析关系 × 组件数)`，但**本层没有实现**：
查询发生在 `_build_components_from_analysis` 函数体内部，运行期替换只能在函数返回后
拿到结果，无法改其中间的查询语句；要生效只能整段复制这个 70 行函数，而实测该函数
在 2807 组件的仓库上总共只占 0.378 s / 8.662 s（4.4%），其中线性扫描只是它的一部分，
收益上限约 1.8%。为一个 1.8% 的上限去复制上游函数体，换来的是「上游一改就静默走偏」
的维护风险，不划算。

**上游侧曾提过一个同源修复的 PR（#168 → #169），两个都已关闭——不再往上提交。**
那些改动本身是有效的（四个文件、24 条测试、三个真实仓库上依赖图逐项相同），想接手的话
fork `ikliml666/CodeWiki` 的分支 `perf/graph-scanner-redundant-work` 还在。本模块不依赖
它：即使上游将来自己合入同源修复，本模块的各条补丁也只会因锚点消失而自动跳过。

## 实测收益（本仓库，42 文件）

按补丁逐条消融（`Wxxy-CampusLogin`，2807 组件 / 8201 条关系）：

| 已装补丁 | 耗时 | 本步贡献 |
| --- | --- | --- |
| 无 | 21.54 s | — |
| ① 预编码 | 13.78 s | 7.76 s |
| ① + scope 记忆化 | 5.27 s | 8.51 s |
| ① + ② + ③ Rust 字段记忆化 | 5.16 s | 0.11 s |

Rust 那条在 Rust 占比低时贡献很小，但在 Rust 密集仓库上是增长最快的一处（见上）。

本仓库全装后 73.87 s → 1.41 s（52.4×）；`dependsOn` 集合指纹在补丁前后完全相同。
三个仓库的产物指纹均与未打补丁时一致（C1–C4 逐项相同）。

绝对耗时随本仓源码增长而漂移（每轮文档/代码变动都会改变被分析的文件集），所以判断收益
看比值与指纹，不要跨轮次比较绝对值。

## 为什么写在插件里而不是改上游

`.probe-fsoft/src` 是 editable 安装的**冻结快照**，被 `.gitignore` 排除、零文件被
git 跟踪（改它等于改本机现场，重跑 `tools/fsoft-engine/setup-env.sh` 就丢）。所以
修复走运行期替换层——与 `channel_breaker.py`（模型通道熔断）、
`full_parallel_runtime.py`（模块并行）同一套模式，安装点在 `entry.py` 建 adapter
之前。这套选择与上游无关：`.probe-fsoft/src` 是本地冻结快照，无论上游怎么改，插件
都得在运行期适配它——上游若将来自己修了同样的地方，本模块的补丁会因为锚点消失而自动跳过。

## 与 channel_breaker 相反的失败姿态

`channel_breaker` 找不到锚点时 `raise RuntimeError` 是对的：它的补丁不装就没有
熔断，整轮会烧光额度。这里的补丁不装**只是慢**，图仍然正确——所以锚点不匹配时只
记一条 warning 并跳过该条补丁。把「优化没生效」升级成「编译失败」是拿正确性陪葬
性能，方向反了。

## 光「吞掉异常」不够：必须自愈，而不是把异常留给上游

这条是踩出来的，值得单独写：**运行期**抛出异常时，光在补丁里吞掉是不够的，也绝
不能让它漏出去。

上游的逐文件入口是宽泛的 `except Exception: return [], []`
（`javascript.py:858-860` 等）。补丁闭包依赖上游的内部方法（`_find_child_by_type`、
`_get_node_text`、`children`），上游给这些方法加一个参数就是一次签名漂移；此时补丁
抛出的 `TypeError` 会被上游**吞成空结果**，该文件的组件与调用关系静默消失——

    实测：给 _find_child_by_type 加一个 keyword-only 参数
          analyze_javascript_file_treesitter 由 4 nodes / 4 rels 变成 0 / 0

这不是「变慢」，是「图少了一块」，而模块划分与文章生成全都建立在这张图上。所以
每个补丁都过一层 `_self_healing`：补丁抛任何异常 → 记 warning、把类属性恢复成原
实现（后续文件不再走补丁）、当场用原实现重跑这一次。结果与未打补丁完全一致，
只是这一处变慢。

同理，`install()` 里对分析器模块的 import 与属性访问也必须守住——类被改名时抛的
`AttributeError` 若穿到 `entry.py` 的宽泛 `except`，会把「一条补丁没装上」升级成
「整轮编译失败」。

## 为什么不用多进程

在重复计算删完之后本仓库 graph 只要 1.4 s，多进程的收益≈0，代价却是 Windows
spawn 启动、pydantic Node 序列化、以及 tree-sitter parser 不能跨进程共享。先删重复
再谈并行，顺序不能反。

判定的依据不是"想想就觉得没必要"，而是：本仓 graph 段现在 1.44 s，其中纯 Python 的
AST 遍历已被压到最低；多进程要付的是**每个文件一次往返序列化**（pydantic Node 有
十余个字段），按 42 个文件、单次序列化 1 ms 量级算，光调度开销就接近或超过剩余的
遍历时间，而且 tree-sitter 的 parser 与 Node 包装对象都不能跨进程共享，每个进程
要重新解析一遍——那等于把已经删掉的重复计算换了个地方重新做。
"""
from __future__ import annotations

import logging

logger = logging.getLogger(__name__)

__all__ = ["install", "PATCH_NAMES"]

# 逐条补丁的稳定标识。探针要按名字逐个断言「这一条装上了」，所以名字属于契约，
# 改名字等于改探针的判据。
#
# 本模块不像 fsoft_runtime 那样落盘续跑状态，没有"用哪个版本的适配器写的"这类
# 历史包袱，所以不需要 ADAPTER_VERSION——照抄那套模式会留下一个无人读取的常量。
PATCH_NAMES = (
    "js-text",
    "ts-text",
    "js-receiver",
    "ts-declared-type",
    "rust-struct-fields",
    "java-variable-type",
    "kotlin-variable-type",
    "csharp-variable-type",
    "cpp-variable-type",
    "scala-variable-type",
    "ruby-receiver-class",
)

_INSTALLED = False
_STATUS: dict = {}


def _self_healing(owner, attr: str, patched, original, name: str):
    """包一层「补丁自己炸了就退回原实现，并把补丁永久摘掉」。

    ## 为什么必须有这一层

    上游的逐文件入口是宽泛的 `except Exception: return [], []`
    （`javascript.py:858-860`、`typescript.py` 同构）。补丁闭包一旦在**运行期**抛出
    ——它的代码引用了上游的 `self._find_child_by_type` / `self._get_node_text` 等
    内部方法，上游给这些方法加个参数就是一次签名漂移——异常会被上游吞掉，该文件的
    组件与调用关系**静默消失**：`analyze_javascript_file_treesitter` 返回 0 nodes /
    0 rels，整份文件从依赖图里蒸发。实测复现：给 `_find_child_by_type` 加一个
    keyword-only 参数后，返回 4/4 变成 0/0。

    这比「优化没生效」严重得多：它不会报错，只会让图少掉一部分，而下游的模块划分、
    文章生成全都基于这张图。所以本模块的失败姿态必须是「补丁自己退场，分析按原样
    跑完」，而不是把异常漏给上游的 except。

    ## 行为

    补丁抛异常时：记一条 warning（说明是哪个补丁、什么异常），把类属性恢复成
    `original`（后续文件不再走补丁），然后用 `original` 重跑这一次——返回值
    与未打补丁时完全一致。如果 `original` 自己也抛，就正常向上抛（此时是上游
    自身的问题，与补丁无关）。
    """

    def guarded(*args, **kwargs):
        try:
            return patched(*args, **kwargs)
        except Exception as exc:  # noqa: BLE001 — 必须捕获全部：放过任何一类都会被上游吞成丢图
            logger.warning(
                "dsh: %s 在运行期出错（%s: %s），已摘除该补丁并按原实现继续；这一处会变慢但结果正确",
                name,
                type(exc).__name__,
                exc,
            )
            setattr(owner, attr, original)
            return original(*args, **kwargs)

    # 把原补丁身上的 __dsh_* 标记原样搬到这层 wrapper 上。
    # 漏掉这一步的后果是真实的：各补丁的幂等检查用 `getattr(original, "__dsh_utf8_cache__")`
    # 判断「这条装过了吗」，而 install() 之后类属性指向的是**这层 wrapper**——标记不在它
    # 身上，判据就永远为假，重复 install() 会一层层往上叠包装（实测 3 次调用叠 3 层，
    # 每层多一次函数调用与一次异常捕获）。
    for attr_name, value in vars(patched).items():
        if attr_name.startswith("__dsh_"):
            setattr(guarded, attr_name, value)
    guarded.__dsh_self_healing__ = True
    guarded.__wrapped__ = original
    return guarded


def _scope_key(node):
    """把一个 scope 节点折成可哈希的键。

    不能用 `id(node)`：tree-sitter 的 Node 是底层树的一层包装，`children` 每次访问
    都可能产出新包装对象，id 不稳定。`(type, start_byte, end_byte)` 在同一棵树内
    唯一且稳定，产物与未打补丁时逐项一致（由 test-graph-runtime.py 与
    probe-graph-patch.py 的 C1–C4 判据共同保证）。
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
    analyzer_cls._get_node_text = _self_healing(
        analyzer_cls, "_get_node_text", _get_node_text, original, f"{label} 文本预编码"
    )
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


def _patch_js_receiver_lookup(js_cls) -> bool:
    """给 JS 的 `_find_new_initializer` 加「按 scope 记忆化」。"""
    return _patch_scope_table(js_cls, "_find_new_initializer", _js_receiver_visit)


def _patch_ts_declared_type(ts_cls) -> bool:
    """给 TS 的 `_find_declared_type` 加「按 scope 记忆化」。"""
    return _patch_scope_table(ts_cls, "_find_declared_type", _ts_declared_visit)


def _patch_rust_struct_fields(cls) -> bool:
    """给 Rust 的 `_struct_field_type` 加「按 (owner, field) 记忆化」。

    上游 `rust.py:733-766`：每个 `self.field.method()` 调用都从**文件根** DFS
    整棵 AST 找 `struct_item`，再扫它的字段。复杂度 O(调用数 × 文件 AST 大小)——
    100/400/1600 次调用的合成用例上实测 28–32 / 697–727 / 13122–14247 ms，
    是全部语言里增长最快的一处（见 docs/graph-scan-hotspots.md）。

    `_struct_field_type` 的返回值只由 (owner, field_name) 决定，与调用点在文件里的
    位置无关（它遍历的是整棵树，不带任何位置上下文），所以按这两项缓存即可。
    缓存挂在分析器实例上——实例与文件一一对应（`_analyze` 每次 new 一个）。
    """
    if not hasattr(cls, "_struct_field_type"):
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
    cls._struct_field_type = _self_healing(
        cls, "_struct_field_type", _struct_field_type, original, "Rust struct 字段索引"
    )
    return True


def _nearest_node(node, types):
    current = node.parent
    while current is not None and current.type not in types:
        current = current.parent
    return current


def _patch_scoped_variable_type(cls, method_types, class_types, marker: str) -> bool:
    """记忆化 Java/Kotlin/C# 的方法与最近类两层类型推断。

    原实现先找最近方法，查参数与局部声明；未命中后找最近类，查构造参数与
    字段/属性（java.py:499-559、kotlin.py:446-537、csharp.py:641-682）。调用点位置
    不参与选择，因此键是两个祖先节点身份加变量名。方法为 None 时类键仍能区分
    同文件的多个顶层类。top_level_nodes 在三个上游函数体里都未被读取，不进键。
    """
    method_name = "_find_variable_type"
    original = getattr(cls, method_name, None)
    if original is None:
        logger.warning("dsh: %s 没有 %s，跳过变量类型记忆化", cls.__name__, method_name)
        return False
    if getattr(original, marker, False):
        return True
    cache_attr = f"_dsh_{cls.__name__}_variable_type"

    def _find_variable_type(self, node, variable_name, *args):
        cache = self.__dict__.get(cache_attr)
        if cache is None:
            cache = {}
            self.__dict__[cache_attr] = cache
        method_node = _nearest_node(node, method_types)
        class_node = _nearest_node(node, class_types)
        key = (
            _scope_key(method_node) if method_node is not None else None,
            _scope_key(class_node) if class_node is not None else None,
            variable_name,
        )
        if key not in cache:
            cache[key] = original(self, node, variable_name, *args)
        return cache[key]

    setattr(_find_variable_type, marker, True)
    setattr(
        cls,
        method_name,
        _self_healing(cls, method_name, _find_variable_type, original, f"{cls.__name__} 变量类型记忆化"),
    )
    return True


def _patch_java_variable_type(cls) -> bool:
    return _patch_scoped_variable_type(
        cls,
        ("method_declaration", "constructor_declaration"),
        ("class_declaration",),
        "__dsh_java_variable_type__",
    )


def _patch_kotlin_variable_type(cls) -> bool:
    return _patch_scoped_variable_type(
        cls,
        ("function_declaration",),
        ("class_declaration", "object_declaration"),
        "__dsh_kotlin_variable_type__",
    )


def _patch_csharp_variable_type(cls) -> bool:
    from codewiki.src.be.dependency_analyzer.analyzers.csharp import _TYPE_DECLS

    return _patch_scoped_variable_type(
        cls,
        ("method_declaration", "constructor_declaration", "local_function_statement"),
        _TYPE_DECLS,
        "__dsh_csharp_variable_type__",
    )


def _patch_cpp_variable_type(cls) -> bool:
    """按 (最内层块, 变量名) 记忆化 C++ 的一次完整祖先链推断。

    cpp.py:538-549 从调用点沿每层 compound_statement/field_declaration_list/
    translation_unit 查变量，并在 function_definition 查参数，首个命中即返回。
    最内层块决定整条祖先链；同一块内答案一致，内层块的同名声明不会污染外层。
    首次调用原实现，既保持搜索顺序，也保证热点调用次数有真实下界。
    """
    method_name = "_find_variable_type"
    original = getattr(cls, method_name, None)
    if original is None:
        logger.warning("dsh: C++ 分析器没有 _find_variable_type，跳过变量类型记忆化")
        return False
    if getattr(original, "__dsh_cpp_variable_type__", False):
        return True

    def _find_variable_type(self, node, variable_name: str):
        cache = self.__dict__.get("_dsh_cpp_variable_types")
        if cache is None:
            cache = {}
            self.__dict__["_dsh_cpp_variable_types"] = cache
        block = _nearest_node(node, ("compound_statement", "field_declaration_list", "translation_unit"))
        key = (_scope_key(block) if block is not None else None, variable_name)
        if key not in cache:
            cache[key] = original(self, node, variable_name)
        return cache[key]

    _find_variable_type.__dsh_cpp_variable_type__ = True
    cls._find_variable_type = _self_healing(
        cls, method_name, _find_variable_type, original, "C++ 变量类型逐层记忆化"
    )
    return True


def _patch_scala_variable_type(cls) -> bool:
    """按 (方法, 类, 变量名, 位置桶) 缓存 Scala 类型推断。

    scala.py:567-581 先查方法参数；:583-603 只查 start_byte 小于调用点的直接
    局部声明；:605-635 再查最近类参数与字段。声明边界切分位置桶，同桶答案一致；
    只按方法缓存会把局部声明前的类字段错误复用到声明之后。
    """
    from codewiki.src.be.dependency_analyzer.analyzers.scala import (
        _METHOD_DEFINITION_NODES,
        _TYPE_DEFINITION_NODES,
    )

    method_name = "_find_variable_type"
    original = getattr(cls, method_name, None)
    if original is None:
        logger.warning("dsh: Scala 分析器没有 _find_variable_type，跳过变量类型记忆化")
        return False
    if getattr(original, "__dsh_scala_variable_type__", False):
        return True

    def _find_variable_type(self, node, variable_name: str):
        cache = self.__dict__.get("_dsh_scala_variable_types")
        if cache is None:
            cache = {}
            self.__dict__["_dsh_scala_variable_types"] = cache
        method_node = _nearest_node(node, _METHOD_DEFINITION_NODES)
        class_node = _nearest_node(node, _TYPE_DEFINITION_NODES)
        scope_key = (
            _scope_key(method_node) if method_node is not None else None,
            _scope_key(class_node) if class_node is not None else None,
            variable_name,
        )
        indexes = self.__dict__.get("_dsh_scala_declaration_indexes")
        if indexes is None:
            indexes = {}
            self.__dict__["_dsh_scala_declaration_indexes"] = indexes
        if scope_key not in indexes:
            boundaries = []
            if method_node is not None:
                body = method_node.child_by_field_name("body")
                if body is not None and body.type == "block":
                    # 同名声明边界每个 (方法, 类, 变量) 只提取一次。
                    boundaries = [
                        child.start_byte
                        for child in body.children
                        if child.type in ("val_definition", "var_definition")
                        and self._field_text(child, "pattern") == variable_name
                    ]
            indexes[scope_key] = boundaries
        bucket = sum(boundary < node.start_byte for boundary in indexes[scope_key])
        key = (*scope_key, bucket)
        if key not in cache:
            cache[key] = original(self, node, variable_name)
        return cache[key]

    _find_variable_type.__dsh_scala_variable_type__ = True
    cls._find_variable_type = _self_healing(
        cls, method_name, _find_variable_type, original, "Scala 变量类型位置索引"
    )
    return True


def _patch_ruby_receiver_class(cls) -> bool:
    """按 (最近 method/singleton_method, 变量名) 缓存 Ruby 构造器推断。

    ruby.py:860-865 的方法祖先查找是调用点唯一上下文，随后
    _find_new_assignment 总是从同一个方法根做正序递归 DFS；调用点位置不参与。
    """
    method_name = "_receiver_class"
    original = getattr(cls, method_name, None)
    if original is None:
        logger.warning("dsh: Ruby 分析器没有 _receiver_class，跳过接收者类型记忆化")
        return False
    if getattr(original, "__dsh_ruby_receiver_class__", False):
        return True

    def _receiver_class(self, call_node, receiver_name: str):
        scope_node = _nearest_node(call_node, ("method", "singleton_method"))
        if scope_node is None:
            return None
        cache = self.__dict__.get("_dsh_ruby_receiver_classes")
        if cache is None:
            cache = {}
            self.__dict__["_dsh_ruby_receiver_classes"] = cache
        key = (_scope_key(scope_node), receiver_name)
        if key not in cache:
            cache[key] = original(self, call_node, receiver_name)
        return cache[key]

    _receiver_class.__dsh_ruby_receiver_class__ = True
    cls._receiver_class = _self_healing(
        cls, method_name, _receiver_class, original, "Ruby 接收者类型记忆化"
    )
    return True



def _guarded_install(patch_fn, module, class_name: str, *args) -> bool:
    """把「补丁函数可能抛」收敛成「这一条没装上」。

    补丁函数本身已经处理了「方法不存在」的情形（返回 False），但模块里连分析器**类**
    都不存在时会抛 AttributeError，上游改名也会。这个模块装不上只是慢，不该把编译打挂。

    参数是显式的：`class_name` 一定是要从 module 上取的类名，`*args` 一定原样转给
    patch_fn。早先的版本用 `*extra` + `isinstance(extra[0], str)` 猜哪个参数是类名，
    一旦猜错就把 module 本身当成目标对象、AttributeError 被吞成「跳过」——一个静默
    失效的入口。
    """
    try:
        target = getattr(module, class_name)
    except AttributeError as exc:
        logger.warning("dsh: graph 扫描补丁跳过（%s 里没有 %s）", module.__name__, class_name)
        return False
    try:
        return bool(patch_fn(target, *args))
    except (AttributeError, ImportError) as exc:
        logger.warning("dsh: graph 扫描补丁跳过（%s 锚点缺失：%s）", class_name, exc)
        return False


def _patch_scope_table(cls, method_name: str, visit_factory) -> bool:
    """把「按 scope 记忆化」这套同构逻辑装到某个分析器类上。

    JS 的 `_find_new_initializer` 与 TS 的 `_find_declared_type` 是同一个形状：对每个
    调用点、沿每个祖先 scope 各做一次全子树 DFS。两者只有 `visit`（怎么从节点里取出
    (名字, 类型)）不同，其余逐行相同，所以表构建与缓存安装只写一份。
    """
    cls_name = cls.__name__
    original = getattr(cls, method_name, None)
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
    setattr(
        cls,
        method_name,
        _self_healing(cls, method_name, _patched, original, f"{cls_name}.{method_name} 作用域索引"),
    )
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
        from codewiki.src.be.dependency_analyzer.analyzers import (
            csharp,
            cpp,
            java,
            javascript,
            kotlin,
            ruby,
            rust,
            scala,
            typescript,
        )
    except ImportError as exc:
        logger.warning("dsh: 找不到上游分析器模块（%s），本轮按未打补丁继续", exc)
        return {}

    status = {
        "js-text": _guarded_install(_patch_node_text, javascript, "TreeSitterJSAnalyzer", "JS 分析器"),
        "ts-text": _guarded_install(_patch_node_text, typescript, "TreeSitterTSAnalyzer", "TS 分析器"),
        # 这两条补丁自己从 module 上取类（要同时改类和方法），类名以参数形式交给它。
        "js-receiver": _guarded_install(
            _patch_js_receiver_lookup, javascript, "TreeSitterJSAnalyzer"
        ),
        "ts-declared-type": _guarded_install(
            _patch_ts_declared_type, typescript, "TreeSitterTSAnalyzer"
        ),
        "rust-struct-fields": _guarded_install(
            _patch_rust_struct_fields, rust, "TreeSitterRustAnalyzer"
        ),
        "java-variable-type": _guarded_install(
            _patch_java_variable_type, java, "TreeSitterJavaAnalyzer"
        ),
        "kotlin-variable-type": _guarded_install(
            _patch_kotlin_variable_type, kotlin, "TreeSitterKotlinAnalyzer"
        ),
        "csharp-variable-type": _guarded_install(
            _patch_csharp_variable_type, csharp, "TreeSitterCSharpAnalyzer"
        ),
        "cpp-variable-type": _guarded_install(_patch_cpp_variable_type, cpp, "TreeSitterCppAnalyzer"),
        "scala-variable-type": _guarded_install(
            _patch_scala_variable_type, scala, "TreeSitterScalaAnalyzer"
        ),
        "ruby-receiver-class": _guarded_install(
            _patch_ruby_receiver_class, ruby, "TreeSitterRubyAnalyzer"
        ),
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
