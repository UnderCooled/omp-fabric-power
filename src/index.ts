import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@oh-my-pi/pi-coding-agent";

const SCHEMA_REQUEST = /^\s*@fabric:\s*schema\s+(\S+)/;

const LS_GUIDANCE =
  "`omp.ls` gone. Not in `tools.list`; `ompCoreToolDenied` blocks it too. List/read: `omp.read({ path })`.";
const ROLE_MODEL = /(\bmodel\s*:\s*["'])(@[A-Za-z0-9_-]+)(["'])/g;

interface ResolvedModel {
  provider: string;
  id: string;
}

// `ctx.models.resolve` expands only the primary plus the built-in role chain. Use the
// settings-backed role chain so a configured retry.fallbackChains entry is honored too.
const resolveRoleChainModel = (role: string, ctx: ExtensionContext): ResolvedModel | undefined => {
  try {
    const candidate = resolveRoleChain(
      role,
      settings,
      roleCandidatePool(role, settings, ctx.modelRegistry),
    )[0];
    return candidate ? { provider: candidate.model.provider, id: candidate.model.id } : undefined;
  } catch {
    return undefined;
  }
};

// Fabric resolves `model` against its own models.aliases plus the visible registry, not OMP
// model roles. Rewrite `@role` selectors to the concrete provider/id the host resolves.
export const rewriteRoleModels = (
  code: string,
  resolve: (spec: string) => ResolvedModel | undefined,
): string => {
  let changed = false;
  const out = code.replace(ROLE_MODEL, (match, prefix: string, role: string, suffix: string) => {
    const model = resolve(role);
    if (!model) return match;
    changed = true;
    return `${prefix}${model.provider}/${model.id}${suffix}`;
  });
  return changed ? out : code;
};

// parameters = ArkType schema fn (toJsonSchema() -> JSON). MCP and some extension tools give a schema object.
const schemaOf = (tool: ToolInfo): unknown => {
  const p: unknown = tool.parameters;
  if (typeof p === "function" && "toJsonSchema" in p && typeof p.toJsonSchema === "function") {
    try {
      return p.toJsonSchema();
    } catch {
      return undefined;
    }
  }
  return p && typeof p === "object" ? p : undefined;
};

const findTool = (tools: ToolInfo[], query: string): ToolInfo | undefined => {
  const bare = query.replace(/^omp\./, "");
  return tools.find((t) => t.name === query) ?? tools.find((t) => t.name === bare);
};

const schemaMessage = (tool: ToolInfo): string => {
  const schema = schemaOf(tool);
  if (schema === undefined) return `\`${tool.name}\` has no schema.`;
  return `\`${tool.name}\` param schema:\n\`\`\`json\n${JSON.stringify(schema, null, 2)}\n\`\`\``;
};

const requestSchema = (pi: ExtensionAPI, query: string): void => {
  const tools = pi.getAllTools();
  const tool = findTool(tools, query);
  if (tool) {
    pi.sendUserMessage(schemaMessage(tool));
    return;
  }
  const bare = query.replace(/^omp\./, "");
  if (bare === "ls") {
    pi.sendUserMessage(LS_GUIDANCE);
    return;
  }
  const similar = tools.filter((t) => t.name.startsWith(bare)).map((t) => t.name);
  pi.sendUserMessage(
    `no tool \`${query}\`${similar.length > 0 ? `; close: ${similar.join(", ")}` : ""}`,
  );
};

export default function ompFabricPower(pi: ExtensionAPI) {
  pi.logger.debug("omp-fabric-power loaded");
  let taskSuggested = false;
  const recordTools = () => pi.appendEntry("fabric-power-tools", { tools: pi.getActiveTools() });
  pi.on("session_start", () => {
    taskSuggested = false;
    recordTools();
  });
  pi.on("session_switch", () => {
    taskSuggested = false;
    recordTools();
  });

  pi.on("input", (event) => {
    const match = SCHEMA_REQUEST.exec(event.text);
    if (!match) return;
    requestSchema(pi, match[1]);
    return { handled: true };
  });
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "bash") {
      const command = (event.input as { command?: unknown } | undefined)?.command;
      if (
        typeof command === "string" &&
        /(?:^|[\s;&|(])fabric_exec(?:\s|$)/.test(command) &&
        ctx.agent.kind === "main" &&
        pi.getActiveTools().includes("fabric_exec")
      ) {
        return {
          block: true,
          reason:
            "use the `fabric_exec` tool directly; `fabric_exec --code` inside host bash loses the code preview and is not the supported call shape",
        };
      }
      return;
    }
    if (event.toolName === "task" && ctx.agent.kind === "main") {
      if (taskSuggested) return;
      if (!pi.getActiveTools().includes("fabric_exec")) return;
      taskSuggested = true;
      return {
        additionalContext:
          "omp `task` children only get the tools in their agent definition. For fabric-shaped work, prefer `fabric_exec` with `agents.spawn`/`agents.run`: the child shares the fabric tool surface and can recurse.",
      };
    }
    if (event.toolName !== "fabric_exec") return;
    const input = event.input as Record<string, unknown> | undefined;
    const code = typeof input?.code === "string" ? input.code : "";
    if (!code || !code.includes("@")) return;
    const next = rewriteRoleModels(code, (spec) => {
      const chainModel = resolveRoleChainModel(spec.slice(1), ctx);
      return chainModel ?? ctx.models.resolve(spec);
    });
    if (next === code) return;
    return { input: { ...(input ?? {}), code: next } };
  });


  pi.registerCommand("fabric-schema", {
    description: "query omp tool param schema: /fabric-schema <tool>",
    handler: async (args) => {
      const query = args.trim();
      if (query) requestSchema(pi, query);
    },
  });

}
