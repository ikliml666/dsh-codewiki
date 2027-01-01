"""Language-independent module sizes, file coverage, and file ownership.

Core components are entry points, not a size estimate. A module owns files;
its size includes every indexed component in those files, including methods
which leaf selection intentionally omits. Parent lists may aggregate children,
but a file must have only one leaf owner.
"""

from __future__ import annotations

import logging
import posixpath
import threading
from collections import Counter, defaultdict
from typing import Any

from codewiki.src.be.dependency_analyzer.models.core import Node
from codewiki.src.be.utils import count_tokens
from codewiki.src.config import DEFAULT_MIN_TOKEN_PER_MODULE, Config

logger = logging.getLogger(__name__)


def component_files(ids: list[str], components: dict[str, Node]) -> set[str]:
    return {components[cid].relative_path.replace("\\", "/") for cid in ids if cid in components}


# Node is an unhashable pydantic model; keying by (path, source) avoids id(node)
# reuse across rebuilt graphs while Python's cached str hash keeps lookups O(1).
_NODE_TOKENS_CACHE: dict[tuple[str, str], int] = {}
_NODE_TOKENS_LOCK = threading.Lock()


def _node_tokens(node: Node) -> int:
    src = node.source_code or ""
    key = (node.relative_path, src)
    with _NODE_TOKENS_LOCK:
        hit = _NODE_TOKENS_CACHE.get(key)
    if hit is not None:
        return hit
    tokens = count_tokens(src)
    with _NODE_TOKENS_LOCK:
        if len(_NODE_TOKENS_CACHE) >= 50_000:
            _NODE_TOKENS_CACHE.clear()
        _NODE_TOKENS_CACHE[key] = tokens
    return tokens


def file_token_counts(components: dict[str, Node]) -> dict[str, int]:
    """Sum component source tokens, deliberately retaining overlapping source."""
    totals: dict[str, int] = defaultdict(int)
    for node in components.values():
        totals[node.relative_path.replace("\\", "/")] += _node_tokens(node)
    return dict(totals)


def get_module_token_count(components: dict[str, Node], scope_files: set[str] | None = None) -> int:
    norm_scope = {p.replace("\\", "/") for p in scope_files} if scope_files is not None else None
    return sum(
        _node_tokens(node)
        for node in components.values()
        if norm_scope is None or node.relative_path.replace("\\", "/") in norm_scope
    )


def can_split_module(
    components: dict[str, Node],
    ids: list[str],
    config: Config,
    depth: int,
    *,
    max_depth: int | None = None,
) -> bool:
    """Use the same cost and depth gate for every documentation agent."""
    files = component_files(ids, components)
    limit = config.max_depth if max_depth is None else max_depth
    minimum = getattr(config, "min_token_per_module", DEFAULT_MIN_TOKEN_PER_MODULE)
    return (
        len(files) > 1
        and depth < limit
        and get_module_token_count(components, files)
        >= max(2 * minimum, config.max_token_per_leaf_module * depth)
    )


def _directory_proximity(left: str, right: str) -> int:
    depth = 0
    for a, b in zip(left.split("/")[:-1], right.split("/")[:-1]):
        if a != b:
            break
        depth += 1
    return depth


def nearest_module(
    files: set[str],
    groups: dict[str, set[str]],
    loads: dict[str, int],
    *,
    tokens: int = 0,
    max_tokens: int | None = None,
) -> str:
    """Prefer a fitting sibling, then directory proximity, load and name."""
    return min(
        groups,
        key=lambda name: (
            max_tokens is not None and loads[name] + tokens > max_tokens,
            -max(
                (_directory_proximity(left, right) for left in files for right in groups[name]),
                default=0,
            ),
            loads[name],
            name,
        ),
    )


def coalesce_small_modules(
    tree: dict[str, Any],
    components: dict[str, Node],
    min_tokens: int,
    max_tokens: int | None = None,
) -> tuple[dict[str, Any], dict[str, str]]:
    """Coalesce a flat file partition before children or pages are created.

    Returns the partition and reasons for removed names. A singleton is left
    for the caller to reject as a non-split. No input dictionaries are mutated.
    """
    result = {name: {**info, "components": list(info["components"])} for name, info in tree.items()}
    sizes = file_token_counts(components)
    files = {name: component_files(info["components"], components) for name, info in result.items()}
    loads = {name: sum(sizes[path] for path in paths) for name, paths in files.items()}
    merged: dict[str, tuple[int, str]] = {}
    while len(result) > 1:
        donor = min(result, key=lambda name: (loads[name], name))
        if loads[donor] >= min_tokens:
            break
        target = nearest_module(
            files[donor],
            {name: paths for name, paths in files.items() if name != donor},
            loads,
            tokens=loads[donor],
            max_tokens=max_tokens,
        )
        merged[donor] = (loads[donor], target)
        files[target].update(files.pop(donor))
        loads[target] += loads.pop(donor)
        result[target]["components"] = sorted(
            set(result[target]["components"]) | set(result.pop(donor)["components"]),
            key=lambda cid: (components[cid].relative_path, cid),
        )
        result[target]["path"] = posixpath.commonpath(sorted(files[target]))
        logger.info(
            "Merged undersized module '%s' into '%s' (minimum %d tokens)", donor, target, min_tokens
        )
    reasons = {}
    for donor, (tokens, target) in merged.items():
        while target in merged:
            target = merged[target][1]
        reasons[donor] = f"{tokens} code tokens below minimum {min_tokens}; merged into '{target}'"
    return result, reasons


def complete_file_candidates(
    ids: list[str], components: dict[str, Node], scope_files: set[str] | None = None
) -> list[str]:
    """Keep entry points and add one stable representative per uncovered file."""
    scope = (
        {node.relative_path.replace("\\", "/") for node in components.values()} if scope_files is None else {p.replace("\\", "/") for p in scope_files}
    )
    selected = {cid for cid in ids if cid in components and components[cid].relative_path.replace("\\", "/") in scope}
    covered = component_files(list(selected), components)
    for cid in sorted(components):
        node = components[cid]
        path = node.relative_path.replace("\\", "/")
        # A supported source file may also have capped artifact entry points.
        # Retain its full-source representative for documentation as code.
        if path in scope and (path not in covered or node.component_type == "file"):
            selected.add(cid)
            covered.add(path)
    return sorted(selected, key=lambda cid: (components[cid].relative_path, cid))


def normalize_module_partition(
    proposed: dict[str, Any], candidates: list[str], components: dict[str, Node]
) -> dict[str, Any]:
    """Turn an untrusted flat proposal into a complete, disjoint file partition.

    Votes use distinct known IDs in the current file scope. All candidates of
    a file follow its winning group, including IDs omitted from the response.
    Unassigned files prefer the nearest directory, then the smallest group.
    An entirely unusable proposal returns {}, letting clustering use its
    deterministic structural fallback instead.
    """
    by_file: dict[str, list[str]] = defaultdict(list)
    for cid in candidates:
        if cid in components:
            by_file[components[cid].relative_path.replace("\\", "/")].append(cid)
    votes: dict[str, Counter] = defaultdict(Counter)
    for name, info in proposed.items():
        if not isinstance(name, str) or not isinstance(info, dict):
            continue
        ids = info.get("components", [])
        if not isinstance(ids, list):
            continue
        for raw in ids:
            if not isinstance(raw, str):
                continue
            cid = raw.split(" (artifact:", 1)[0].strip().replace("\\", "/")
            if cid in components and components[cid].relative_path.replace("\\", "/") in by_file:
                votes[components[cid].relative_path.replace("\\", "/")][name] += 1
            elif posixpath.normpath(cid) in by_file:
                votes[posixpath.normpath(cid)][name] += 1
    if not votes:
        return {}

    missing_count = len(by_file.keys() - votes.keys())
    conflicting_count = sum(len(groups) > 1 for groups in votes.values())
    if missing_count or conflicting_count:
        logger.warning(
            "Reconciling module file assignments: %d omitted files, %d files assigned to multiple "
            "groups; restoring complete file ownership.",
            missing_count,
            conflicting_count,
        )

    assigned: dict[str, list[str]] = defaultdict(list)
    for path in sorted(votes):
        winner = min(votes[path], key=lambda name: (-votes[path][name], name))
        assigned[winner].append(path)
    sizes = file_token_counts(components)
    loads = {name: sum(sizes[path] for path in paths) for name, paths in assigned.items()}

    def proximity(left: str, right: str) -> int:
        left_parts = left.split("/")[:-1]
        right_parts = right.split("/")[:-1]
        depth = 0
        for a, b in zip(left_parts, right_parts):
            if a != b:
                break
            depth += 1
        return depth

    for path in sorted(by_file.keys() - votes.keys()):
        winner = min(
            assigned,
            key=lambda name: (
                -max(proximity(path, other) for other in assigned[name]),
                loads[name],
                name,
            ),
        )
        assigned[winner].append(path)
        loads[winner] += sizes[path]

    return {
        name: {
            "path": posixpath.commonpath(paths),
            "components": [cid for path in sorted(paths) for cid in sorted(set(by_file[path]))],
            "children": {},
        }
        for name, paths in assigned.items()
    }


def module_file_owners(tree: dict[str, Any], components: dict[str, Node]) -> dict[str, list[str]]:
    owners: dict[str, list[str]] = defaultdict(list)

    def walk(level: dict[str, Any], parent: tuple[str, ...]) -> None:
        for name, info in level.items():
            path = (*parent, name)
            children = info.get("children") or {}
            if children:
                walk(children, path)
            else:
                for file in component_files(info.get("components", []), components):
                    owners[file.replace("\\", "/")].append("/".join(path))

    walk(tree, ())
    return dict(owners)


def reconcile_module_file_ownership(
    tree: dict[str, Any],
    components: dict[str, Node],
) -> dict[str, int]:
    """Ensure each graph file has exactly one leaf owner without dropping component cids.

    Only cross-leaf duplicates and unowned files are adjusted: components of a single
    file inside its owning leaf are all preserved so core_component_ids stay complete.
    """
    leaf_paths: list[tuple[str, ...]] = []

    def collect(level: dict[str, Any], parent: tuple[str, ...]) -> None:
        for name, info in level.items():
            if not isinstance(info, dict):
                continue
            path = (*parent, name)
            children = info.get("children") or {}
            if children:
                collect(children, path)
            else:
                leaf_paths.append(path)

    collect(tree, ())
    if not leaf_paths:
        return {"removed_duplicates": 0, "assigned_missing": 0}

    file_to_cids: dict[str, list[str]] = defaultdict(list)
    for cid, node in components.items():
        rel = str(getattr(node, "relative_path", "") or "").replace("\\", "/")
        if rel:
            file_to_cids[rel].append(cid)
    for rel in file_to_cids:
        file_to_cids[rel].sort()

    def lookup(path_key: tuple[str, ...]) -> dict[str, Any]:
        cur: dict[str, Any] = tree
        for depth, part in enumerate(path_key):
            if depth > 0:
                cur = cur.get("children", {})
            cur = cur[part]
        return cur

    def cid_file(cid: str) -> str | None:
        node = components.get(cid)
        if node is None:
            return None
        return str(getattr(node, "relative_path", "") or "").replace("\\", "/") or None

    owner_of: dict[str, str] = {}
    claimed: set[str] = set()
    removed = 0
    for path_key in leaf_paths:
        info = lookup(path_key)
        key = "/".join(path_key)
        leaf_files: set[str] = set()
        kept: list[str] = []
        for cid in info.get("components") or []:
            rel = cid_file(cid)
            if rel is None:
                kept.append(cid)
                continue
            if rel in leaf_files:
                # Same file already owned by THIS leaf: keep every component cid of it.
                kept.append(cid)
                continue
            if rel in claimed:
                removed += 1
                continue
            leaf_files.add(rel)
            claimed.add(rel)
            owner_of[rel] = key
            kept.append(cid)
        info["components"] = kept

    missing = sorted(set(file_to_cids) - claimed)
    dir_to_owner: dict[str, str] = {}
    for rel, owner in owner_of.items():
        d = posixpath.dirname(rel.replace("\\", "/"))
        dir_to_owner.setdefault(d, owner)
    by_key = {"/".join(p): p for p in leaf_paths}
    assigned = 0
    for rel in missing:
        d = posixpath.dirname(rel.replace("\\", "/"))
        target_key = dir_to_owner.get(d)
        if target_key is None:
            target_key = min(
                by_key,
                key=lambda k: (len(lookup(by_key[k]).get("components") or []), k),
            )
        info = lookup(by_key[target_key])
        cids = list(info.get("components") or [])
        for cid in file_to_cids[rel]:
            if cid not in cids:
                cids.append(cid)
        info["components"] = cids
        dir_to_owner.setdefault(d, target_key)
        assigned += 1
        logger.info("Reconciled unowned file %s into module %s", rel, target_key)

    return {"removed_duplicates": removed, "assigned_missing": assigned}


def validate_module_file_coverage(
    tree: dict[str, Any],
    components: dict[str, Node],
    scope_files: set[str] | None = None,
) -> None:
    """Fail before saving a partial/overlapping tree; {} is intentional one-page mode."""
    if not tree:
        return
    expected = {
        p.replace("\\", "/")
        for p in (scope_files if scope_files is not None else component_files(list(components), components))
    }
    owners = module_file_owners(tree, components)
    missing = sorted(expected - owners.keys())
    duplicates = {path: modules for path, modules in owners.items() if len(modules) > 1}
    outside = sorted(owners.keys() - expected)
    if missing or duplicates or outside:
        raise ValueError(
            f"Invalid module file coverage: missing={missing}, duplicate_owners={duplicates}, "
            f"outside_scope={outside}"
        )
    logger.info(
        "Module file coverage: %d/%d files owned, 0 missing, 0 duplicate owners",
        len(owners),
        len(expected),
    )


def prepare_submodule_partition(
    specs: dict[str, list[str]],
    parent_ids: list[str],
    components: dict[str, Node],
    existing_children: dict[str, Any],
) -> dict[str, list[str]]:
    """Partition the remaining parent files without stealing an existing child's files."""
    locked = set(module_file_owners(existing_children, components))
    scope = component_files(parent_ids, components) - locked
    candidates = complete_file_candidates(parent_ids, components, scope)
    normalized = normalize_module_partition(
        {name: {"components": ids} for name, ids in specs.items()}, candidates, components
    )
    return {name: info["components"] for name, info in normalized.items()}


def prepare_sized_submodule_partition(
    specs: dict[str, list[str]],
    parent_ids: list[str],
    components: dict[str, Node],
    existing_children: dict[str, Any],
    min_tokens: int,
    max_tokens: int | None = None,
) -> tuple[dict[str, list[str]], dict[str, str]]:
    """Plan a meaningful delegation, including explanations before any mutation."""
    partition = prepare_submodule_partition(specs, parent_ids, components, existing_children)
    tree, reasons = coalesce_small_modules(
        {name: {"components": ids} for name, ids in partition.items()},
        components,
        min_tokens,
        max_tokens,
    )
    for name in specs.keys() - partition.keys():
        reasons[name] = "no unassigned files in the current module scope"
    if len(tree) < 2:
        for name in partition:
            tokens = get_module_token_count(
                components, component_files(partition[name], components)
            )
            detail = (
                f"{tokens} code tokens below minimum {min_tokens}; " if tokens < min_tokens else ""
            )
            reasons[name] = (
                detail + "partition has fewer than two viable children after applying the "
                f"{min_tokens}-token minimum; no child pages created, write these files directly in the parent"
            )
        return {}, reasons
    return {name: info["components"] for name, info in tree.items()}, reasons
