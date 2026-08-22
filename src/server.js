/**
 * dsh-plugin-dida365 — host half.
 *
 * 滴答清单 (DIDA365 / TickTick) integration for DeepSeek Harness:
 *  - reads the Bearer API token from the `dida365` settings namespace
 *    (`apiToken`, schema-declared secret) with the plugin entry config as
 *    the composition base layer;
 *  - keeps one MCP client connection to https://mcp.dida365.com (Streamable
 *    HTTP, Bearer auth) and registers every server tool on `ctx.tools` under
 *    the `mcp__dida365__<tool>` namespace so the agent can operate on tasks;
 *  - a bridge tool `dida365_bound_list` resolves the calling agent's session
 *    → workspace → bound list and returns the list with its undone tasks;
 *  - per-workspace list bindings are persisted under
 *    `$DSH_HOME/plugin-data/dida365/bindings.json` and served to the browser
 *    half (settings card + @mention candidates) through guarded same-origin
 *    routes on `ctx.webServer` (`/dida365/*`).
 *
 * The MCP server returns concatenated pretty-printed JSON objects (one per
 * line for list_projects, one blob for get_project_with_undone_tasks), so a
 * tolerant brace-tracked splitter is used wherever payloads are parsed.
 */
import z from "@deepseek-ai/schemastery";
import { installSettingsSection, settingsNamespace } from "@deepseek-ai/dsh-settings";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z as zod } from "zod";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { extractText, shapeMentionTasks, splitJsonObjects } from "./parse.js";

const DEPENDENCY = "webServer";
export const name = "dsh-plugin-dida365";
export const inject = ["webServer", "tools"];

export const DEFAULT_API_BASE = "https://mcp.dida365.com";
export const SERVER_NAME = "dida365";
const PREFIX = "/dida365";
/** Tool-call timeout for one MCP request (ms). */
const TOOL_CALL_TIMEOUT_MS = 60_000;
/** Bound-list undone-task cache TTL (ms) — mention typing is keystroke hot. */
const UNDONE_CACHE_TTL = 30_000;
/** Project list cache TTL (ms). */
const PROJECTS_CACHE_TTL = 60_000;
/** Max mention candidates returned per lookup. */
const MENTION_LIMIT = 50;
/** Max undone tasks fetched from the bound list for mention candidates. */
const MENTION_SCAN_LIMIT = 300;

const Config = z.object({
	apiToken: z.string().role("secret").default(""),
	apiBase: z.string().default(DEFAULT_API_BASE),
});

/* ------------------------------------------------------------------ *
 * Bindings store: workspaceId -> { projectId, projectName, updatedAt }.
 * ------------------------------------------------------------------ */
function dataDir() {
	return process.env.DSH_PLUGIN_DIDA365_DATA ?? join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "plugin-data", "dida365");
}
let bindingsPath;
function storePath() {
	if (!bindingsPath) bindingsPath = join(dataDir(), "bindings.json");
	return bindingsPath;
}
function loadBindings() {
	try {
		const parsed = JSON.parse(readFileSync(storePath(), "utf8"));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}
let bindings = loadBindings();
let persistTail = Promise.resolve();
function persistBindings() {
	persistTail = persistTail.then(() => {
		try {
			mkdirSync(dataDir(), { recursive: true });
			const tmp = storePath() + ".tmp";
			writeFileSync(tmp, JSON.stringify(bindings, null, 2));
			renameSync(tmp, storePath());
		} catch (error) {
			console.error("[dsh-plugin-dida365] persist bindings failed:", error);
		}
	});
	return persistTail;
}

/** Resolve the workspace owning a session, via the durable registry. */
function workspaceOfSession(workspaceRegistry, sessionId) {
	if (!workspaceRegistry || typeof sessionId !== "string" || sessionId.length === 0) return undefined;
	return workspaceRegistry.list().find((ws) => ws.sessionIds.includes(sessionId));
}

/* ------------------------------------------------------------------ *
 * MCP connection manager: connects with the configured token, registers
 * every server tool on ctx.tools, and serves reads for the browser half.
 * ------------------------------------------------------------------ */
const RawCallToolResultSchema = zod.record(zod.string(), zod.unknown());

function createManager(ctx) {
	/** Resolve the workspace registry lazily at every use (see apply()). */
	const resolveRegistry = () => (typeof ctx.get === "function" ? ctx.get("workspaceRegistry") : undefined);
	/** @type {{client: Client, transport: any} | null} */
	let live = null;
	/** @type {Map<string, () => void>} registered ctx.tools disposers. */
	let disposers = new Map();
	let connecting = null;
	let connected = false;
	let lastError = null;
	let config = { apiToken: "", apiBase: DEFAULT_API_BASE };
	let projectsCache = { at: 0, projects: null };
	/** @type {Map<string, { at: number, tasks: unknown[] }>} */
	const undoneCache = new Map();

	function configured() {
		return typeof config.apiToken === "string" && config.apiToken.length > 0;
	}

	async function ensure() {
		if (connecting) return connecting;
		if (live && connected) return live;
		connecting = connect();
		try {
			await connecting;
			return live;
		} finally {
			connecting = null;
		}
	}

	async function connect() {
		await teardownLive();
		if (!configured()) {
			connected = false;
			lastError = null;
			ctx.logger.info(`[dida365] no API token configured — MCP tools not registered`);
			return null;
		}
		const client = new Client({ name: "dsh-plugin-dida365", version: "0.1.0" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(config.apiBase), {
			requestInit: {
				headers: { Authorization: `Bearer ${config.apiToken}` },
			},
		});
		try {
			await client.connect(transport);
			const tools = await client.request({ method: "tools/list" }, ListToolsResultSchema, { timeout: TOOL_CALL_TIMEOUT_MS });
			const nextDisposers = new Map();
			for (const tool of tools.tools) {
				const def = makeMcpDefinition(client, tool);
				nextDisposers.set(tool.name, ctx.tools.register(def));
			}
			live = { client, transport };
			disposers = nextDisposers;
			connected = true;
			lastError = null;
			projectsCache = { at: 0, projects: null };
			undoneCache.clear();
			ctx.logger.info(`[dida365] connected to ${config.apiBase}, ${tools.tools.length} tools registered as mcp__dida365__*`);
		} catch (error) {
			connected = false;
			lastError = error;
			try { await client.close(); } catch { /* ignore */ }
			ctx.logger.warn(`[dida365] MCP connection failed: ${String(error)}`);
			throw error;
		}
		return live;
	}

	async function teardownLive() {
		for (const dispose of disposers.values()) {
			try { dispose(); } catch { /* ignore */ }
		}
		disposers = new Map();
		if (live) {
			try { await live.client.close(); } catch { /* ignore */ }
			live = null;
		}
		connected = false;
	}

	/** Reconfigure (token/base may have changed) and reconnect. */
	async function setConfig(next) {
		const changed = next.apiToken !== config.apiToken || next.apiBase !== config.apiBase;
		config = { apiToken: next.apiToken ?? "", apiBase: next.apiBase || DEFAULT_API_BASE };
		if (!changed && (live || !configured())) return;
		try {
			await ensure();
		} catch {
			/* lastError already recorded */
		}
	}

	function status() {
		return {
			configured: configured(),
			connected,
			error: lastError ? String(lastError?.message ?? lastError) : null,
			apiBase: config.apiBase,
			boundWorkspaces: Object.keys(bindings).length,
			toolsRegistered: disposers.size,
		};
	}

	/** One MCP call through the shared client; auto-reconnects on stale state. */
	async function call(rawName, args, signal) {
		const handle = await ensure();
		if (!handle) throw new Error("滴答清单未配置 API 口令（设置 → 插件 → 滴答清单）");
		const result = await handle.client.request(
			{ method: "tools/call", params: { name: rawName, arguments: args ?? {} } },
			RawCallToolResultSchema,
			{ signal, timeout: TOOL_CALL_TIMEOUT_MS }
		);
		const text = extractText(result.content);
		if (result.isError === true) throw new Error(text || `${rawName} failed`);
		return result;
	}

	async function listProjects() {
		const now = Date.now();
		if (projectsCache.projects !== null && now - projectsCache.at < PROJECTS_CACHE_TTL) return projectsCache.projects;
		/* unpaginated on purpose: only the unpaginated response includes the
		 * virtual "inbox" project that users may want to bind */
		const result = await call("list_projects", {}, undefined);
		const objs = splitJsonObjects(extractText(result.content));
		const projects = objs
			.filter((o) => o && typeof o.id === "string" && typeof o.name === "string")
			.map((o) => ({ id: o.id, name: o.name, closed: o.closed === true, kind: o.kind ?? null, color: o.color ?? null }));
		projects.sort((a, b) => Number(a.closed) - Number(b.closed) || a.name.localeCompare(b.name, "zh-Hans-CN"));
		projectsCache = { at: now, projects };
		return projects;
	}

	async function undoneTasksOf(projectId) {
		const now = Date.now();
		const cached = undoneCache.get(projectId);
		if (cached && now - cached.at < UNDONE_CACHE_TTL) return cached.tasks;
		const result = await call("get_project_with_undone_tasks", { project_id: projectId }, undefined);
		const objs = splitJsonObjects(extractText(result.content));
		const payload = objs.find((o) => o && typeof o === "object" && Array.isArray(o.tasks));
		const tasks = Array.isArray(payload?.tasks) ? payload.tasks : [];
		undoneCache.set(projectId, { at: now, tasks });
		return tasks;
	}

	async function mentionCandidates(sessionId, query) {
		const session = sessionId ? workspaceOfSession(resolveRegistry(), sessionId) : undefined;
		const binding = session ? bindings[session.id] : undefined;
		if (!session || !binding || !binding.projectId) {
			return { bound: false, project: null, tasks: [] };
		}
		let tasks;
		try {
			tasks = await undoneTasksOf(binding.projectId);
		} catch (error) {
			ctx.logger.warn(`[dida365] mention lookup failed for ${binding.projectId}: ${String(error)}`);
			return { bound: true, project: { id: binding.projectId, name: binding.projectName ?? "" }, tasks: [], error: String(error?.message ?? error) };
		}
		return {
			bound: true,
			project: { id: binding.projectId, name: binding.projectName ?? "" },
			tasks: shapeMentionTasks(tasks, binding.projectId, query, MENTION_LIMIT, MENTION_SCAN_LIMIT),
		};
	}

	return {
		setConfig,
		status,
		call,
		listProjects,
		undoneTasksOf,
		mentionCandidates,
		async dispose() {
			await teardownLive();
		},
	};
}

/** Tool definition bridging one MCP tool onto ctx.tools (mcp__dida365__<tool>). */
function makeMcpDefinition(client, tool) {
	return {
		name: `mcp__${SERVER_NAME}__${tool.name}`,
		description: tool.description ?? "",
		parameters: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object", properties: {} },
		output: {
			schema: {
				type: "object",
				properties: {
					content: { type: "array", items: {} },
					structuredContent: {},
				},
				required: ["content"],
				additionalProperties: false,
			},
			render(_args, value) {
				return [{ type: "text", text: extractText(value?.content) }];
			},
		},
		async execute(args, exec) {
			const result = await client.request(
				{ method: "tools/call", params: { name: tool.name, arguments: args && typeof args === "object" ? args : {} } },
				RawCallToolResultSchema,
				{ signal: exec.signal, timeout: TOOL_CALL_TIMEOUT_MS }
			);
			const text = extractText(result.content);
			if (result.isError === true) throw new Error(text || `${tool.name} failed`);
			return {
				content: result.content,
				...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
			};
		},
	};
}

/** Bridge tool: current session's workspace → bound list → undone tasks. */
function bridgeToolDefinition(manager) {
	return {
		name: "dida365_bound_list",
		description: [
			"查看当前会话所在工作区绑定的滴答清单清单及其未完成任务。",
			"该工作区在「设置 → 插件 → 滴答清单」中绑定了某个清单（project）；调用后返回该项目的信息与未完成任务列表（每个任务含 id / title / projectId）。",
			"对话中形如 <dida365-task id=\"...\" title=\"...\"> 的内容是被 @ 提及的清单内任务，其 id 可用于 mcp__dida365__* 系列工具（如 mcp__dida365__complete_task、mcp__dida365__update_task、mcp__dida365__get_task_in_project、mcp__dida365__add_comment）。",
			"未绑定清单时调用会报错，此时请先提示用户在设置中绑定。",
		].join("\n"),
		parameters: { type: "object", properties: {} },
		output: {
			schema: {
				type: "object",
				properties: {
					project: {},
					tasks: { type: "array", items: {} },
				},
				required: ["project", "tasks"],
				additionalProperties: true,
			},
			render(_args, value) {
				const project = value?.project;
				const tasks = Array.isArray(value?.tasks) ? value.tasks : [];
				const lines = [
					`绑定清单: ${project?.name ?? "(未知)"} (projectId=${project?.id ?? ""})`,
					`未完成任务 ${tasks.length} 条:`,
				];
				for (const t of tasks.slice(0, 30)) {
					lines.push(`- [${t.id}] ${t.title ?? ""}${t.dueDate ? ` (due ${t.dueDate})` : ""}${t.priority ? ` 优先级${t.priority}` : ""}`);
				}
				return [{ type: "text", text: lines.join("\n") }];
			},
		},
		async execute(_args, exec) {
			const sessionId = exec?.agent?.id;
			const session = sessionId ? workspaceOfSession(manager.workspaceRegistryForBridge(), sessionId) : undefined;
			const binding = session ? bindings[session.id] : undefined;
			if (!session) throw new Error("无法确定当前会话所属工作区");
			if (!binding || !binding.projectId) throw new Error(`工作区「${session.title}」尚未绑定滴答清单清单（设置 → 插件 → 滴答清单）`);
			const project = await manager.projectById(binding.projectId);
			const tasks = await manager.undoneTasksOf(binding.projectId);
			return {
				project: { id: binding.projectId, name: project?.name ?? binding.projectName ?? "" },
				tasks: tasks.slice(0, 200).map((t) => ({
					id: String(t?.id ?? ""),
					title: String(t?.title ?? ""),
					projectId: String(t?.projectId ?? binding.projectId),
					priority: t?.priority ?? 0,
					dueDate: t?.dueDate ?? null,
					isAllDay: t?.isAllDay ?? false,
				})),
			};
		},
	};
}

/* ------------------------------------------------------------------ *
 * HTTP routes (`/dida365/*`) for the browser half.
 * ------------------------------------------------------------------ */
function sameOrigin(req, res) {
	const origin = req.headers.origin;
	if (origin === undefined) return true;
	try {
		const host = req.headers.host ?? "";
		return new URL(origin).host === host;
	} catch {
		return false;
	}
}
function json(res, status, body) {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(body));
}
function readBody(req) {
	return new Promise((resolve, reject) => {
		let text = "";
		req.on("data", (chunk) => {
			text += chunk;
			if (text.length > 1_000_000) reject(new Error("body too large"));
		});
		req.on("end", () => {
			try {
				resolve(text.length === 0 ? {} : JSON.parse(text));
			} catch (error) {
				reject(error);
			}
		});
		req.on("error", reject);
	});
}

function registerRoutes(ctx, manager) {
	return ctx.webServer.register({
		kind: "prefix",
		path: PREFIX,
		async handler(req, res) {
			if (!sameOrigin(req, res)) {
				json(res, 403, { error: "cross-origin rejected" });
				return;
			}
			const url = new URL(req.url ?? "/", "http://x");
			const rest = url.pathname.slice(PREFIX.length);
			const method = req.method ?? "GET";
			try {
				/* GET /status — configuration / connection summary (never the token) */
				if (rest === "/status" && method === "GET") {
					json(res, 200, manager.status());
					return;
				}

				/* GET /workspaces — workspace registry + per-workspace binding */
				if (rest === "/workspaces" && method === "GET") {
					const registry = manager.workspaceRegistryForBridge();
					const workspaces = (registry?.list() ?? []).map((ws) => ({
						id: ws.id,
						title: ws.title,
						path: ws.path,
						sessionCount: ws.sessionIds.length,
						binding: bindings[ws.id] ?? null,
					}));
					json(res, 200, { workspaces });
					return;
				}

				/* GET /projects — dida365 project list for the bind dropdown */
				if (rest === "/projects" && method === "GET") {
					const projects = await manager.listProjects();
					json(res, 200, { projects });
					return;
				}

				/* POST /bind — { workspaceId, projectId } */
				if (rest === "/bind" && method === "POST") {
					const body = await readBody(req);
					const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
					const projectId = typeof body.projectId === "string" ? body.projectId : "";
					const registry = manager.workspaceRegistryForBridge();
					const workspace = registry?.get(workspaceId);
					if (!workspace) {
						json(res, 400, { error: "unknown workspace" });
						return;
					}
					if (projectId.length === 0) {
						json(res, 400, { error: "projectId is required" });
						return;
					}
					const projects = await manager.listProjects();
					const project = projects.find((p) => p.id === projectId) ?? (projectId === "inbox" ? { id: "inbox", name: "Inbox", closed: false, kind: "TASK" } : undefined);
					if (!project) {
						json(res, 404, { error: "unknown dida365 project", projects: projects.map((p) => ({ id: p.id, name: p.name })).slice(0, 20) });
						return;
					}
					bindings[workspaceId] = { projectId: project.id, projectName: project.name, updatedAt: new Date().toISOString() };
					await persistBindings();
					json(res, 200, { ok: true, binding: bindings[workspaceId] });
					return;
				}

				/* DELETE /bind?workspaceId= */
				if (rest === "/bind" && method === "DELETE") {
					const workspaceId = url.searchParams.get("workspaceId") ?? "";
					if (bindings[workspaceId]) {
						delete bindings[workspaceId];
						await persistBindings();
					}
					json(res, 200, { ok: true });
					return;
				}

				/* POST /tasks — @mention candidates for one session */
				if (rest === "/tasks" && method === "POST") {
					const body = await readBody(req);
					const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
					const query = typeof body.query === "string" ? body.query : "";
					const result = await manager.mentionCandidates(sessionId, query);
					json(res, 200, result);
					return;
				}

				json(res, 404, { error: "not found" });
			} catch (error) {
				ctx.logger.warn(`[dida365] route ${method} ${rest} failed: ${String(error)}`);
				json(res, 500, { error: String(error?.message ?? error) });
			}
		},
	});
}

const SYSTEM_CONTEXT = [
	"## 滴答清单 (DIDA365) 任务管理",
	"工作区可在「设置 → 插件 → 滴答清单」中绑定一个滴答清单清单（list/project）。绑定后：",
	"- 用户在对话中输入 @ 可从绑定清单中选择任务；被提及的任务在提交后序列化为 <dida365-task id=\"任务id\" title=\"任务标题\">，它是模型可见的任务引用。",
	"- 使用 dida365_bound_list 工具查看当前工作区绑定清单及其未完成任务（含任务的 id 与 projectId）。",
	"- 通过 mcp__dida365__* 系列工具操作任务：complete_task / update_task / create_task / move_task / add_comment / get_task_in_project / delete_task 等；操作涉及绑定的清单时优先使用其 projectId。",
	"- 若用户要求操作某个 @ 提及的任务，直接使用其 id；找不到时先用 dida365_bound_list 或 mcp__dida365__get_project_with_undone_tasks 确认。",
	"- 任务操作失败时向用户如实说明，不要把失败说成成功。",
].join("\n");

export function apply(ctx, config) {
	/** Workspace registry must be resolved lazily: services can come online
	 *  after this plugin's apply runs, so every read site resolves live. */
	const resolveWorkspaceRegistry = () => (typeof ctx.get === "function" ? ctx.get("workspaceRegistry") : undefined);

	/* --- settings: `dida365` namespace, entry config as base layer --- */
	const entry = {
		apiToken: typeof config?.apiToken === "string" ? config.apiToken : "",
		apiBase: typeof config?.apiBase === "string" && config.apiBase.length > 0 ? config.apiBase : DEFAULT_API_BASE,
	};
	let source = () => entry;
	const manager = createManager(ctx);
	manager.workspaceRegistryForBridge = resolveWorkspaceRegistry;
	manager.projectById = async (projectId) => {
		const projects = await manager.listProjects();
		return projects.find((p) => p.id === projectId) ?? (projectId === "inbox" ? { id: "inbox", name: "Inbox", closed: false, kind: "TASK" } : undefined);
	};

	installSettingsSection(ctx, settingsNamespace("dida365"), Config, entry, {
		setSource(fn) {
			source = () => {
				const value = fn();
				return {
					apiToken: typeof value?.apiToken === "string" ? value.apiToken : entry.apiToken,
					apiBase: typeof value?.apiBase === "string" && value.apiBase.length > 0 ? value.apiBase : entry.apiBase,
				};
			};
		},
		onChange() {
			void manager.setConfig(source()).catch((error) => {
				ctx.logger.error(`[dida365] reconfigure failed: ${String(error)}`);
			});
		},
	});

	/* --- bindings + routes --- */
	registerRoutes(ctx, manager);

	/* --- agent-facing bridge tool + guidance --- */
	if (typeof ctx.get === "function") {
		const tools = ctx.get("tools");
		if (tools) {
			ctx.effect(() => tools.register(bridgeToolDefinition(manager)), "dida365.bridgeTool");
		}
		const systemPrompt = ctx.get("systemPrompt");
		if (systemPrompt) {
			ctx.effect(() => systemPrompt.context({ name: "dida365", order: 220, text: () => SYSTEM_CONTEXT }), "dida365.systemPrompt");
		}
	}

	/* --- teardown --- */
	ctx.effect(() => {
		return () => {
			void manager.dispose();
		};
	}, "dida365.dispose");
}

export { Config, splitJsonObjects };