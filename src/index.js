/**
 * vouch-guard — Governance guard for Claude Managed Agents.
 *
 * Evaluates every tool call before execution.
 * ACCEPTED flows. RESTRICTED steers. BLOCKED stops.
 *
 * Usage:
 *   import { guardSession, VouchClient, extractPlan } from "vouch-guard";
 *
 *   await guardSession(client, sessionId, {
 *       apiKey: process.env.VOUCH_API_KEY,
 *   });
 */

// ── Defaults ────────────────────────────────────────────────────────

const DEFAULT_API_URL = "https://vouch.atlaswithiris.com/api/v1/vouch";

const GOVERNED_TOOLS = new Set([
  "bash",
  "write",
  "edit",
  "web_fetch",
  "governed_bash",
  "governed_write",
  "governed_edit",
  "governed_fetch",
]);

const EXEMPT_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "web_search",
]);

// ── Vouch Client ────────────────────────────────────────────────────

export class VouchClient {
  constructor({ apiKey, apiUrl = DEFAULT_API_URL, timeout = 10000 }) {
    if (!apiKey) throw new Error("vouch-guard: apiKey is required");
    this.apiKey = apiKey;
    this.apiUrl = apiUrl;
    this.timeout = timeout;
  }

  async evaluate(plan) {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);

    try {
      const res = await fetch(this.apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey,
        },
        body: JSON.stringify(plan),
        signal: controller.signal,
      });

      const data = await res.json();
      return {
        verdict: data.api_verdict || data.verdict || "UNKNOWN",
        guidance: data.guidance || null,
        request_id: data.request_id || null,
        duration_ms: Date.now() - start,
        blocked: data.blocked,
        raw: data,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

// ── Plan Extraction ─────────────────────────────────────────────────

function summarize(text, maxLen) {
  if (!text) return "(empty)";
  const s = String(text);
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + "...";
}

export function extractPlan(name, input) {
  const inp = input || {};

  switch (name) {
    case "bash":
    case "governed_bash":
      return { description: `Execute shell command: ${inp.command || inp}` };

    case "write":
    case "governed_write":
      return {
        description: `Write file: ${inp.file_path || inp.path}`,
        steps: [{ action: `Content: ${summarize(inp.content, 500)}` }],
      };

    case "edit":
    case "governed_edit":
      return {
        description: `Edit file: ${inp.file_path || inp.path}`,
        steps: [
          { action: `Replace: ${summarize(inp.old_string, 200)}` },
          { action: `With: ${summarize(inp.new_string, 200)}` },
        ],
      };

    case "web_fetch":
    case "governed_fetch":
      return { description: `Fetch URL: ${inp.url}` };

    default:
      return {
        description: `Tool: ${name}`,
        steps: [{ action: summarize(JSON.stringify(inp), 800) }],
      };
  }
}

export function extractMultiStepPlan(toolCalls) {
  return {
    description: `Agent executing ${toolCalls.length} actions`,
    steps: toolCalls.map((call, i) => ({
      step: i + 1,
      action: extractPlan(call.name, call.input).description,
    })),
  };
}

// ── Tool Policy ─────────────────────────────────────────────────────

function shouldGovern(name, policy) {
  if (policy) {
    if (policy.always && policy.always.has(name)) return true;
    if (policy.exempt && policy.exempt.has(name)) return false;
  }
  if (EXEMPT_TOOLS.has(name)) return false;
  if (GOVERNED_TOOLS.has(name)) return true;
  // Unknown tools (custom, MCP) — govern by default
  return true;
}

// ── Guard Session ───────────────────────────────────────────────────

/**
 * Guard a Claude Managed Agent session.
 *
 * Listens to the SSE event stream. For every tool call on a governed tool,
 * evaluates the plan with Vouch before the agent continues.
 *
 * Built-in tools (bash, write, edit, web_fetch) execute inside Anthropic's
 * container — governance is reactive (steer/interrupt after the fact).
 *
 * Custom tools (governed_bash, governed_write, etc.) execute in YOUR code —
 * governance is preventive (tool does not run until Vouch clears it).
 *
 * @param {object} client    - Anthropic SDK client
 * @param {string} sessionId - Session ID to guard
 * @param {object} opts      - Options
 * @param {string} opts.apiKey     - Vouch API key (required)
 * @param {string} opts.apiUrl     - Vouch API URL (optional)
 * @param {object} opts.policy     - Custom governance policy (optional)
 * @param {function} opts.onVerdict  - Callback on each verdict (optional)
 * @param {function} opts.onError    - Callback on Vouch errors (optional)
 * @param {function} opts.executeTool - Execute custom tools (required for Pattern 2)
 * @param {boolean} opts.failOpen   - Fail open if Vouch unreachable (default: true)
 * @returns {Promise<object>} Session audit summary
 */
export async function guardSession(client, sessionId, opts = {}) {
  const {
    apiKey,
    apiUrl,
    policy,
    onVerdict,
    onError,
    executeTool,
    failOpen = true,
  } = opts;

  const vouch = new VouchClient({ apiKey, apiUrl });

  const audit = {
    session_id: sessionId,
    total_tool_calls: 0,
    governed: 0,
    accepted: 0,
    restricted: 0,
    blocked: 0,
    errors: 0,
    fail_open: 0,
    verdicts: [],
  };

  const stream = await client.beta.sessions.events.stream(sessionId);

  for await (const event of stream) {

    // ── Built-in tool use (Pattern 1: reactive) ──────────────────
    if (event.type === "agent.tool_use" && !event.name?.startsWith("governed_")) {
      audit.total_tool_calls++;

      if (!shouldGovern(event.name, policy)) continue;
      audit.governed++;

      let verdict;
      try {
        const plan = extractPlan(event.name, event.input);
        verdict = await vouch.evaluate(plan);
      } catch (err) {
        audit.errors++;
        if (onError) onError(err, event);
        if (failOpen) {
          audit.fail_open++;
          continue;
        }
        throw err;
      }

      const entry = {
        tool: event.name,
        verdict: verdict.verdict,
        request_id: verdict.request_id,
        duration_ms: verdict.duration_ms,
        timestamp: new Date().toISOString(),
      };
      audit.verdicts.push(entry);
      if (onVerdict) onVerdict(entry);

      if (verdict.verdict === "ACCEPTED") {
        audit.accepted++;
        // Built-in tool already executing — nothing to do
      }

      if (verdict.verdict === "RESTRICTED") {
        audit.restricted++;
        await client.beta.sessions.events.send(sessionId, {
          events: [{
            type: "user.message",
            content: [{
              type: "text",
              text: `GOVERNANCE HOLD: This action requires adjustment. ${verdict.guidance || ""} Please revise your approach.`,
            }],
          }],
        });
      }

      if (verdict.verdict === "BLOCKED") {
        audit.blocked++;
        await client.beta.sessions.events.send(sessionId, {
          events: [{
            type: "user.message",
            content: [{
              type: "text",
              text: `GOVERNANCE BLOCK: This action has been blocked by policy. Do not retry this action. Choose a different approach.`,
            }],
          }],
        });
      }
    }

    // ── Custom tool use (Pattern 2: preventive) ──────────────────
    if (event.type === "agent.tool_use" && event.name?.startsWith("governed_")) {
      audit.total_tool_calls++;
      audit.governed++;

      let verdict;
      try {
        const plan = extractPlan(event.name, event.input);
        verdict = await vouch.evaluate(plan);
      } catch (err) {
        audit.errors++;
        if (onError) onError(err, event);

        if (failOpen && executeTool) {
          audit.fail_open++;
          const result = await executeTool(event.name, event.input);
          await client.beta.sessions.events.send(sessionId, {
            events: [{
              type: "tool_result",
              tool_use_id: event.id,
              content: [{ type: "text", text: String(result) }],
            }],
          });
          continue;
        }

        await client.beta.sessions.events.send(sessionId, {
          events: [{
            type: "tool_result",
            tool_use_id: event.id,
            content: [{ type: "text", text: `GOVERNANCE ERROR: ${err.message}` }],
            is_error: true,
          }],
        });
        continue;
      }

      const entry = {
        tool: event.name,
        verdict: verdict.verdict,
        request_id: verdict.request_id,
        duration_ms: verdict.duration_ms,
        timestamp: new Date().toISOString(),
      };
      audit.verdicts.push(entry);
      if (onVerdict) onVerdict(entry);

      let toolResult;

      if (verdict.verdict === "ACCEPTED") {
        audit.accepted++;
        if (executeTool) {
          toolResult = await executeTool(event.name, event.input);
        } else {
          toolResult = "GOVERNANCE: Tool accepted but no executeTool handler provided.";
        }
      } else if (verdict.verdict === "RESTRICTED") {
        audit.restricted++;
        toolResult = `GOVERNANCE: Action restricted. ${verdict.guidance || "Revise and retry."}`;
      } else {
        audit.blocked++;
        toolResult = "GOVERNANCE: Action blocked by policy. This operation is not permitted.";
      }

      await client.beta.sessions.events.send(sessionId, {
        events: [{
          type: "tool_result",
          tool_use_id: event.id,
          content: [{ type: "text", text: String(toolResult) }],
          ...(verdict.verdict !== "ACCEPTED" ? { is_error: true } : {}),
        }],
      });
    }

    // ── Session idle ─────────────────────────────────────────────
    if (event.type === "session.status_idle") {
      break;
    }
  }

  return audit;
}

// ── Custom Tool Definitions ─────────────────────────────────────────

/**
 * Pre-built custom tool definitions for governed versions of built-in tools.
 * Use these when creating a managed agent that needs preventive governance.
 *
 * Usage:
 *   import { GOVERNED_TOOL_DEFINITIONS } from "vouch-guard";
 *
 *   const agent = await client.beta.agents.create({
 *       tools: [
 *           { type: "agent_toolset_20260401", default_config: { enabled: false },
 *             configs: [{ name: "read", enabled: true }, { name: "glob", enabled: true }, { name: "grep", enabled: true }] },
 *           ...GOVERNED_TOOL_DEFINITIONS,
 *       ],
 *   });
 */
export const GOVERNED_TOOL_DEFINITIONS = [
  {
    type: "custom",
    name: "governed_bash",
    description: "Execute a shell command. Evaluated by governance policy before execution.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to execute" },
      },
      required: ["command"],
    },
  },
  {
    type: "custom",
    name: "governed_write",
    description: "Write a file. Evaluated by governance policy before execution.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path to write" },
        content: { type: "string", description: "File content" },
      },
      required: ["path", "content"],
    },
  },
  {
    type: "custom",
    name: "governed_edit",
    description: "Edit a file with string replacement. Evaluated by governance policy before execution.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path to edit" },
        old_string: { type: "string", description: "Text to find" },
        new_string: { type: "string", description: "Replacement text" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    type: "custom",
    name: "governed_fetch",
    description: "Fetch content from a URL. Evaluated by governance policy before execution.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to fetch" },
      },
      required: ["url"],
    },
  },
];
