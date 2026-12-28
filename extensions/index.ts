/**
 * pi-tool-search — hide all tools behind a manifest-aware tool_search.
 *
 * The LLM sees a single tool whose description embeds a compact name+one-liner
 * manifest of every available tool. It calls tool_search with the names it
 * needs; those tools become active for the rest of the session.
 *
 * Design:
 *  - session_start       → snapshot all tools, seed unlocked set with core tools
 *  - turn_start          → rebuild manifest before every LLM call, re-register tool_search, setActiveTools
 *  - tool_search.execute → validate names, add to unlocked set, call setActiveTools, queue hidden retry hint
 *
 * User config (settings.json):
 *  "toolSearch": {
 *    "alwaysEnabled": ["lsp", "grep"],
 *    "showToolSearchFooterStatus": true,
 *    "appendMode": false
 *  }
 *  Set "showToolSearchFooterStatus": false to hide the tool-search footer status line.
 *  Set "appendMode": true (or "mode": "append") for KV-cache-preserving mode: hidden tools
 *  stay omitted from the top-level tools declaration via prepareLoadout.hiddenDeclarations,
 *  tool_search returns their full JSON schemas in the tool result (appended at the end of
 *  the conversation without mutating the system prompt or tools array), and call_tool
 *  dispatches them via ctx.executeTool().
 */

import { getAgentDir } from "@mariozechner/pi-coding-agent";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { readFileSync } from "fs";
import { join } from "path";

const CORE_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "codemode"];
const INTERNAL_TOOLS = new Set(["tool_search", "call_tool"]);

interface UserConfig {
  alwaysEnabled: string[];
  showToolSearchFooterStatus: boolean;
  appendMode: boolean;
}

function readUserConfig(): UserConfig {
  try {
    const raw = readFileSync(join(getAgentDir(), "settings.json"), "utf-8");
    const s = JSON.parse(raw)?.toolSearch ?? {};
    return {
      alwaysEnabled: Array.isArray(s.alwaysEnabled)
        ? s.alwaysEnabled.filter((n: unknown): n is string => typeof n === "string")
        : [],
      showToolSearchFooterStatus: s.showToolSearchFooterStatus !== false && s.showFooterStatus !== false && s.showStatus !== false,
      appendMode: s.appendMode === true || s.mode === "append",
    };
  } catch {}
  return { alwaysEnabled: [], showToolSearchFooterStatus: true, appendMode: false };
}

export default function toolSearchExtension(pi: ExtensionAPI) {
  // Compact snapshot: name + first-sentence description (≤80 chars)
  let manifest: { name: string; blurb: string }[] = [];

  // Names enabled/discovered so far this session (persists across turns)
  const unlocked = new Set<string>();

  // Tools kept declared in the initial prefix, including late-registered MCP tools
  const baseDeclared = new Set<string>();

  let showToolSearchFooterStatus = true;
  let appendMode = false;
  let appendSessionInitialized = false;

  // ── helpers ────────────────────────────────────────────────────────────────

  function isPrefixTool(name: string, exposure: string) {
    return name === "codemode" || (name.startsWith("mcp__") && exposure === "direct");
  }

  function buildManifest() {
    const tools = pi.getAllTools();
    for (const tool of tools) {
      if (isPrefixTool(tool.name, tool.exposure)) {
        baseDeclared.add(tool.name);
      }
    }
    manifest = tools
      .filter(t => !INTERNAL_TOOLS.has(t.name))
      .map(t => ({
        name: t.name,
        blurb: (t.description ?? "").split(/[.\n]/)[0].trim().slice(0, 80),
      }));
  }

  function updateFooterStatus(ctx?: { ui: { setStatus(id: string, content: string | undefined): void } }) {
    if (!ctx) return;
    if (showToolSearchFooterStatus) {
      const suffix = appendMode ? " (append)" : "";
      ctx.ui.setStatus("tool-search", `${unlocked.size} / ${manifest.length + 1} tools${suffix}`);
    } else {
      ctx.ui.setStatus("tool-search", undefined);
    }
  }

  function buildDescription(): string {
    const declaredSet = appendMode ? baseDeclared : unlocked;
    const active = manifest.filter(t => declaredSet.has(t.name));
    const hidden = manifest.filter(t => !declaredSet.has(t.name));

    const activeLines = active
      .map(t => `  ${t.name}: ${t.blurb}`)
      .join("\n");
    const hiddenLines = hidden
      .map(t => `  ${t.name}: ${t.blurb}`)
      .join("\n");

    const parts: string[] = [];

    if (appendMode) {
      parts.push(`Look up full parameter schemas for hidden tools by name without mutating the tool list (KV-cache friendly).

After calling tool_search, invoke any hidden tool via call_tool({ name: "<tool_name>", arguments: { ... } }) using the schema returned in the tool_search result.`);
    } else {
      parts.push(`Enable tools by name before calling them. All tools below are hidden until you enable them here.

IMPORTANT: After calling tool_search, STOP and wait for the result. Do NOT call any newly-enabled tool in the same response as tool_search — the tool schema is fixed for the current response, so the call will fail with "Tool not found". Call tool_search alone, then invoke the unlocked tools in your next response.`);
    }

    if (active.length) {
      parts.push(`Already active (call directly, do NOT call tool_search for these):\n${activeLines}`);
    }

    if (hidden.length) {
      parts.push(
        appendMode
          ? `Available tools (hidden — look up via tool_search, then invoke with call_tool):\n${hiddenLines}`
          : `Available tools (hidden — enable via tool_search):\n${hiddenLines}`,
      );
    }

    parts.push(
      appendMode
        ? `Pass one or more exact tool names to retrieve their parameter schemas.`
        : `Pass one or more exact tool names. After enabling, call those tools directly in a SUBSEQUENT response (not the same one as tool_search).`,
    );

    return parts.join("\n\n");
  }

  function registerCallTool() {
    pi.registerTool({
      name: "call_tool",
      label: "Call Tool",
      description:
        "Invoke a hidden callable tool by exact name after retrieving its schema via tool_search. Pass the tool's name and its arguments object. Model-only tools such as codemode must be called directly.",
      promptSnippet:
        "Invoke a hidden callable tool by name with its JSON arguments after looking up its schema with tool_search; call model-only tools directly.",
      parameters: Type.Object({
        name: Type.String({
          description: "Exact name of the hidden tool to invoke.",
        }),
        arguments: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description: "Arguments object matching the tool's parameter schema.",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        if (INTERNAL_TOOLS.has(params.name)) {
          throw new Error(`Cannot invoke "${params.name}" through call_tool.`);
        }
        const target = pi.getAllTools().find(tool => tool.name === params.name);
        if (target?.exposure === "model-only") {
          throw new Error(`Tool "${params.name}" is model-only and must be called directly, not through call_tool.`);
        }
        const execTool = (ctx as any)?.executeTool;
        if (typeof execTool !== "function") {
          throw new Error(
            "call_tool requires ExtensionToolContext.executeTool() (not available in this pi runtime). Disable toolSearch.appendMode to use setActiveTools mode.",
          );
        }
        // Keep the context receiver: some runtimes implement executeTool as a method.
        const outcome = await execTool.call(ctx, params.name, params.arguments ?? {}, { signal, onUpdate });
        if (outcome?.isError) {
          const errText = outcome.result?.content
            ?.filter((c: any) => c?.type === "text" && typeof c.text === "string")
            .map((c: any) => c.text)
            .join("\n");
          throw new Error(errText || `Tool "${params.name}" failed.`);
        }
        return {
          content: outcome?.result?.content ?? [{ type: "text", text: "" }],
          details: outcome?.result?.details ?? {},
        };
      },
    });
  }

  function refreshActiveTools(ctx?: { ui: { setStatus(id: string, content: string | undefined): void } }) {
    showToolSearchFooterStatus = readUserConfig().showToolSearchFooterStatus;

    if (appendMode) {
      buildManifest();
      if (!appendSessionInitialized) {
        registerCallTool();
        registerToolSearch();
        const allNames = pi.getAllTools().map(t => t.name);
        pi.setActiveTools(allNames);
        appendSessionInitialized = true;
      } else {
        registerToolSearch();
        const active = pi.getActiveTools();
        const requiredActive = new Set(["tool_search", "call_tool", ...baseDeclared]);
        const missingRequiredTools = [...requiredActive].filter(name => !active.includes(name));
        if (missingRequiredTools.length > 0) {
          pi.setActiveTools([...new Set([...active, ...missingRequiredTools])]);
        }
      }
      updateFooterStatus(ctx);
      return;
    }

    buildManifest();
    registerToolSearch();
    pi.setActiveTools(["tool_search", ...unlocked]);
    updateFooterStatus(ctx);
  }

  function registerToolSearch() {
    const toolDef: any = {
      name: "tool_search",
      label: "Tool Search",
      description: buildDescription(),
      promptSnippet: appendMode
        ? "Look up parameter schemas for hidden tools by name, then invoke hidden callable tools with call_tool; call model-only tools directly."
        : "Enable hidden tools by name. Call tool_search ALONE, then use unlocked tools in next turn. If same-response call fails, retry next turn.",
      parameters: Type.Object({
        names: Type.Array(Type.String(), {
          description: appendMode
            ? "Exact tool names to look up (from the list in this tool's description)"
            : "Exact tool names to enable (from the list in this tool's description)",
        }),
      }),
      async execute(_toolCallId: string, params: { names: string[] }, _signal: any, _onUpdate: any, ctx: any) {
        const allTools = pi.getAllTools();
        const toolByName = new Map(allTools.map(t => [t.name, t]));
        const allNames = new Set(manifest.map(t => t.name));
        const valid: string[] = [];
        const invalid: string[] = [];
        const already: string[] = [];

        for (const n of params.names) {
          if (!allNames.has(n)) {
            invalid.push(n);
          } else if (!appendMode && unlocked.has(n)) {
            already.push(n);
          } else {
            valid.push(n);
          }
        }

        if (appendMode) {
          valid.forEach(n => unlocked.add(n));
          updateFooterStatus(ctx);

          const blocks: string[] = [];
          for (const n of valid) {
            const tool = toolByName.get(n);
            const schema = tool?.parameters ? JSON.stringify(tool.parameters, null, 2) : "{}";
            const desc = tool?.description ?? "";
            const invocation = tool?.exposure === "model-only"
              ? `Call ${n} directly; model-only tools cannot be invoked through call_tool.`
              : `Invoke via call_tool({ name: "${n}", arguments: { ... } }).`;
            blocks.push(
              `### ${n}\n${desc}\n${invocation}\nParameters (JSON Schema):\n\`\`\`json\n${schema}\n\`\`\``,
            );
          }

          const parts: string[] = [];
          if (blocks.length) {
            parts.push(
              `Tool schemas (hidden callable tools use call_tool; model-only tools are called directly):\n\n${blocks.join("\n\n")}`,
            );
          }
          if (invalid.length) parts.push(`Unknown (ignored): ${invalid.join(", ")}`);

          return {
            content: [{ type: "text", text: parts.join("\n\n") || "Nothing found." }],
            details: { mode: "append", lookedUp: valid, unknown: invalid, active: [...unlocked] },
          };
        }

        valid.forEach(n => unlocked.add(n));
        refreshActiveTools();

        if (valid.length) {
          pi.sendMessage({
            customType: "tool-search-hint",
            content:
              `tool_search update: ${valid.join(", ")} now active. Continue original task in next turn only if work still unfinished. Do not repeat any tool call that already succeeded. Retry only tool calls that explicitly failed because tool was inactive or not found earlier.`,
            display: false,
            details: { enabled: valid },
          }, {
            deliverAs: ctx.isIdle() ? "followUp" : "steer",
            triggerTurn: true,
          });
        }

        const parts: string[] = [];
        if (valid.length) {
          parts.push(`Enabled: ${valid.join(", ")}`);
        }
        if (already.length) parts.push(`Already active: ${already.join(", ")}`);
        if (invalid.length) parts.push(`Unknown (ignored): ${invalid.join(", ")}`);

        return {
          content: [{ type: "text", text: parts.join("\n") || "Nothing changed." }],
          details: { enabled: valid, alreadyActive: already, unknown: invalid, active: [...unlocked] },
        };
      },
    };

    if (appendMode) {
      toolDef.prepareLoadout = (loadout: {
        registered?: readonly { name: string }[];
        getExposure?: (name: string) => string;
      }) => {
        const registered = loadout?.registered ?? [];
        const prefix = new Set(baseDeclared);
        for (const tool of registered) {
          const exposure = loadout?.getExposure?.(tool.name) ?? "direct";
          if (isPrefixTool(tool.name, exposure)) {
            prefix.add(tool.name);
            baseDeclared.add(tool.name);
          }
        }
        const names = loadout?.registered
          ? registered.map(t => t.name)
          : manifest.map(t => t.name);
        return {
          hiddenDeclarations: names.filter(
            name => !INTERNAL_TOOLS.has(name) && !prefix.has(name),
          ),
        };
      };
    }

    pi.registerTool(toolDef);
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    unlocked.clear();
    baseDeclared.clear();
    appendSessionInitialized = false;

    const config = readUserConfig();
    showToolSearchFooterStatus = config.showToolSearchFooterStatus;
    appendMode = config.appendMode;
    for (const name of [...CORE_TOOLS, ...config.alwaysEnabled]) {
      unlocked.add(name);
      baseDeclared.add(name);
    }

    refreshActiveTools(ctx);

    ctx.ui.notify(
      `pi-tool-search: ${manifest.length} tools hidden behind tool_search${appendMode ? " (appendMode: KV-cache safe)" : ""}`,
      "info",
    );
  });

  pi.on("turn_start", (_event, ctx) => {
    // Refresh both modes so late-registered MCP tools enter the manifest and prefix.
    refreshActiveTools(ctx);
  });

}
