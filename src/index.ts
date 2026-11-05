import type { ExtensionAPI, ToolInfo } from "@oh-my-pi/pi-coding-agent";

const SCHEMA_REQUEST = /^\s*@fabric:\s*schema\s+(\S+)/;

const LS_GUIDANCE =
  "`omp.ls` gone. Not in `tools.list`; `ompCoreToolDenied` blocks it too. List/read: `omp.read({ path })`.";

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

  pi.on("input", (event) => {
    const match = SCHEMA_REQUEST.exec(event.text);
    if (!match) return;
    requestSchema(pi, match[1]);
    return { handled: true };
  });

  pi.registerCommand("fabric-schema", {
    description: "query omp tool param schema: /fabric-schema <tool>",
    handler: async (args) => {
      const query = args.trim();
      if (query) requestSchema(pi, query);
    },
  });

}
