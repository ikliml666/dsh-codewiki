from pydantic_ai import RunContext, Tool
from codewiki.src.be.agent_tools.deps import CodeWikiDeps


async def read_code_components(ctx: RunContext[CodeWikiDeps], component_ids: list[str]) -> str:
    """Read the code of a given component id

    Args:
        component_ids: The ids of the components to read, e.g. ["sweagent/types.py::AgentRunResult", "auth/middleware.py::verify_token"] where the part before :: is the file path and the part after :: is the component name
    """

    results = []

    for component_id in component_ids:
        if component_id not in ctx.deps.components:
            results.append(f"# Component {component_id} not found")
        else:
            results.append(
                f"# Component {component_id}:\n{ctx.deps.components[component_id].source_code.strip()}\n\n"
            )

    return "\n".join(results)


read_code_components_tool = Tool(
    function=read_code_components,
    name="read_code_components",
    description=(
        "Read the code of a list of component ids in ONE call. Pass every id you need "
        "at once (e.g. [\"pkg/types.py::AgentRunResult\", \"pkg/auth.py::verify_token\"]); "
        "do not issue one call per id, and do not re-read a component whose code is "
        "already in the conversation."
    ),
    takes_ctx=True,
)
