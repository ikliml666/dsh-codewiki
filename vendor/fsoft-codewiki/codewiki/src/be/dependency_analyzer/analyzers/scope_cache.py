"""Scope-keyed memoisation helpers shared by the language analyzers.

Several analyzers re-derive the type of a variable at *every* `x.method()`
call site by walking up the ancestor chain and doing a full-subtree DFS on
each enclosing scope.  The answer does not depend on the call site, so the
same work is repeated thousands of times per file.

These helpers cache the answer on the analyzer instance, which corresponds
one-to-one with a file.  A module-level cache would leak answers across files.

The key must include every input the answer depends on.  For most analyzers
that is the enclosing method node plus the variable name; a few need more:

* C++ searches every enclosing block and returns the first hit, so the key is
  the innermost block.
* Scala only looks at `val`/`var` declarations *before* the call site, so the
  key also carries a bucket derived from the declaration boundaries.

Nodes are keyed by `(type, start_byte, end_byte)` rather than `id()`:
tree-sitter's `Node` is a thin wrapper over the underlying tree and
`children` may produce fresh wrapper objects on every access, so `id()` is
not stable.
"""
from __future__ import annotations


def scope_key(node):
    """Fold a scope node into a hashable key that is stable within one tree."""
    if node is None:
        return None
    return (node.type, node.start_byte, node.end_byte)


def nearest_node(node, types):
    """Walk up from `node` to the nearest ancestor whose type is in `types`."""
    current = node.parent
    while current is not None and current.type not in types:
        current = current.parent
    return current


def memoize(analyzer, cache_attr, key_parts, compute):
    """Return `compute()` for `key_parts`, computing it at most once.

    `None` is a valid result and is cached as well -- a miss is an answer.
    """
    cache = analyzer.__dict__.get(cache_attr)
    if cache is None:
        cache = {}
        analyzer.__dict__[cache_attr] = cache
    key = tuple(key_parts)
    if key not in cache:
        cache[key] = compute()
    return cache[key]
