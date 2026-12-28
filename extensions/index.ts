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
 *  "toolSearch": { "alwaysEnabled": ["lsp", "grep"], "showToolSearchFooterStatus": true }
 *  Set "showToolSearchFooterStatus": false to hide the tool-search footer status line.
 */

import { getAgentDir, getSettingsListTheme } from "@mariozechner/pi-coding-agent";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Container, SettingsList, type SettingItem } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { readFileSync } from "fs";
import { join } from "path";

const CORE_TOOLS = ["read", "write", "edit", "bash", "grep", "find"];
const INTERNAL_TOOLS = new Set(["tool_search", "call_tool"]);
const TOOLS_CONFIG_TYPE = "pi-tool-search-tools";

interface ToolsConfigState {
  enabledTools: string[];
}

interface UserConfig {
  alwaysEnabled: string[];
  showToolSearchFooterStatus: boolean;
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
    };
  } catch {}
  return { alwaysEnabled: [], showToolSearchFooterStatus: true };
}

export default function toolSearchExtension(pi: ExtensionAPI) {
  // Compact snapshot: name + first-sentence description (≤80 chars)
  let manifest: { name: string; blurb: string }[] = [];

  // Names enabled so far this session (persists across turns)
  const unlocked = new Set<string>();

  let showToolSearchFooterStatus = true;
  const alwaysEnabled = new Set<string>();

  // ── helpers ────────────────────────────────────────────────────────────────

  function isProtectedTool(name: string) {
    return CORE_TOOLS.includes(name) || alwaysEnabled.has(name) || INTERNAL_TOOLS.has(name);
  }

  function managedTools() {
    return manifest.filter(tool => !isProtectedTool(tool.name));
  }

  function persistToolsConfig() {
    const enabledTools = managedTools()
      .filter(tool => unlocked.has(tool.name))
      .map(tool => tool.name);
    pi.appendEntry<ToolsConfigState>(TOOLS_CONFIG_TYPE, { enabledTools });
  }

  function restoreToolsConfig(ctx: {
    sessionManager: { getBranch(): any[] };
    ui: { setStatus(id: string, content: string | undefined): void };
  }) {
    buildManifest();
    let savedTools: string[] | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === TOOLS_CONFIG_TYPE) {
        const data = entry.data as ToolsConfigState | undefined;
        if (Array.isArray(data?.enabledTools)) savedTools = data.enabledTools;
      }
    }
    if (savedTools) {
      for (const tool of managedTools()) {
        if (savedTools.includes(tool.name)) unlocked.add(tool.name);
        else unlocked.delete(tool.name);
      }
    }
    refreshActiveTools(ctx);
  }

  function setToolEnabled(name: string, enabled: boolean, ctx?: {
    ui: { setStatus(id: string, content: string | undefined): void };
  }) {
    const tool = pi.getAllTools().find(candidate => candidate.name === name);
    if (!tool || INTERNAL_TOOLS.has(name)) throw new Error(`Unknown or internal tool: ${name}`);
    if (isProtectedTool(name)) throw new Error(`Tool "${name}" is protected and cannot be toggled.`);
    if (enabled) unlocked.add(name);
    else unlocked.delete(name);
    refreshActiveTools(ctx);
    persistToolsConfig();
  }

  function buildManifest() {
    manifest = pi.getAllTools()
      .filter(t => !INTERNAL_TOOLS.has(t.name))
      .map(t => ({
        name: t.name,
        blurb: (t.description ?? "").split(/[.\n]/)[0].trim().slice(0, 80),
      }));
  }

  function buildDescription(): string {
    const active = manifest.filter(t => unlocked.has(t.name));
    const hidden = manifest.filter(t => !unlocked.has(t.name));

    const activeLines = active
      .map(t => `  ${t.name}: ${t.blurb}`)
      .join("\n");
    const hiddenLines = hidden
      .map(t => `  ${t.name}: ${t.blurb}`)
      .join("\n");

    const parts: string[] = [];

    parts.push(`Enable tools by name before calling them. All tools below are hidden until you enable them here.

IMPORTANT: After calling tool_search, STOP and wait for the result. Do NOT call any newly-enabled tool in the same response as tool_search — the tool schema is fixed for the current response, so the call will fail with "Tool not found". Call tool_search alone, then invoke the unlocked tools in your next response.`);

    if (active.length) {
      parts.push(`Already active (do NOT call tool_search for these):\n${activeLines}`);
    }

    if (hidden.length) {
      parts.push(`Available tools (hidden — enable via tool_search):\n${hiddenLines}`);
    }

    parts.push(`Pass one or more exact tool names. After enabling, call those tools directly in a SUBSEQUENT response (not the same one as tool_search).`);

    return parts.join("\n\n");
  }

  function refreshActiveTools(ctx?: { ui: { setStatus(id: string, content: string | undefined): void } }) {
    showToolSearchFooterStatus = readUserConfig().showToolSearchFooterStatus;

    buildManifest();
    registerToolSearch();
    pi.setActiveTools(["tool_search", ...unlocked]);

    if (!ctx) return;

    if (showToolSearchFooterStatus) {
      ctx.ui.setStatus("tool-search", `${unlocked.size} / ${manifest.length + 1} tools`);
    } else {
      ctx.ui.setStatus("tool-search", undefined);
    }
  }

  function registerToolSearch() {
    pi.registerTool({
      name: "tool_search",
      label: "Tool Search",
      description: buildDescription(),
      promptSnippet: "Enable hidden tools by name. Call tool_search ALONE, then use unlocked tools in next turn. If same-response call fails, retry next turn.",
      parameters: Type.Object({
        names: Type.Array(Type.String(), {
          description:
            "Exact tool names to enable (from the list in this tool's description)",
        }),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const allNames = new Set(manifest.map(t => t.name));
        const valid: string[] = [];
        const invalid: string[] = [];
        const already: string[] = [];

        for (const n of params.names) {
          if (!allNames.has(n)) {
            invalid.push(n);
          } else if (unlocked.has(n)) {
            already.push(n);
          } else {
            valid.push(n);
          }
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
    });
  }

  // ── /tools command ─────────────────────────────────────────────────────────

  pi.registerCommand("tools", {
    description: "Toggle tool-search-managed tools",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/tools requires TUI mode", "error");
        return;
      }

      buildManifest();
      const items: SettingItem[] = manifest.map(tool => {
        const protectedTool = isProtectedTool(tool.name);
        return {
          id: tool.name,
          label: tool.name,
          description: protectedTool ? "Protected tool" : tool.blurb,
          currentValue: protectedTool ? "always enabled" : unlocked.has(tool.name) ? "enabled" : "disabled",
          values: protectedTool ? undefined : ["enabled", "disabled"],
        };
      });

      await ctx.ui.custom((tui, theme, _kb, done) => {
        const container = new Container();
        container.addChild(new (class {
          render(_width: number) {
            return [theme.fg("accent", theme.bold("Tool Configuration")), ""];
          }
          invalidate() {}
        })());
        const settingsList = new SettingsList(
          items,
          Math.min(items.length + 2, 15),
          getSettingsListTheme(),
          (id, newValue) => setToolEnabled(id, newValue === "enabled", ctx),
          () => done(undefined),
          { enableSearch: true },
        );
        container.addChild(settingsList);
        return {
          capturesViewportInput: settingsList.capturesViewportInput,
          render(width: number) { return container.render(width); },
          invalidate() { container.invalidate(); },
          handleInput(data: string) {
            settingsList.handleInput(data);
            tui.requestRender();
          },
        };
      });
    },
  });

  // ── lifecycle ──────────────────────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    unlocked.clear();

    const config = readUserConfig();
    showToolSearchFooterStatus = config.showToolSearchFooterStatus;
    alwaysEnabled.clear();
    config.alwaysEnabled.forEach(name => alwaysEnabled.add(name));
    for (const name of [...CORE_TOOLS, ...config.alwaysEnabled]) unlocked.add(name);

    restoreToolsConfig(ctx);

    ctx.ui.notify(
      `pi-tool-search: ${manifest.length} tools hidden behind tool_search`,
      "info",
    );
  });

  pi.on("turn_start", (_event, ctx) => {
    // Re-snapshot before every LLM call, not only fresh user prompts.
    // This keeps unlocked tools active for agent-loop continuations too.
    refreshActiveTools(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreToolsConfig(ctx);
  });

}
