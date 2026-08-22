/**
 * dsh-plugin-dida365 — browser half.
 *
 * 1. Settings card (settings.plugin.item, keyed by the `dida365` namespace):
 *    - API 口令 (Bearer token): write-only password field, persisted through
 *      the `dida365` settings namespace (schema-declared secret — the served
 *      value is redacted, so the input is always blank until typed).
 *    - Per-workspace list binding: every workspace gets a dropdown of dida365
 *      projects (from the guarded plugin route) + a bind/unbind action.
 * 2. '@' mention trigger source: typing `@` in a bound workspace lists the
 *    bound list's undone tasks (host route resolves session → workspace →
 *    binding). Picking one inserts a reference; on submit the codec
 *    serializes each occurrence to `<dida365-task id="…" title="…">` so the
 *    agent can operate on the task through the mcp__dida365__* tools.
 */
import React from "react";

const NS = "dida365";
const PREFIX = "/dida365";
const TASK_REF = "dida365-tasks";

/* ------------------------------------------------------------------ *
 * Tiny snapshot store (subscribe/getSnapshot — plain React compatible).
 * ------------------------------------------------------------------ */
function createStore(initial) {
	let state = initial;
	const listeners = new Set();
	return {
		getSnapshot: () => state,
		set(next) {
			if (next === state) return;
			state = next;
			for (const listener of [...listeners]) listener();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

function api(path, options = {}) {
	return fetch(PREFIX + path, {
		headers: { "content-type": "application/json" },
		...options,
	}).then(async (res) => {
		let body = {};
		try {
			body = await res.json();
		} catch { /* non-JSON */ }
		if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
		return body;
	});
}

/* ------------------------------------------------------------------ *
 * Mention reference codec: keep draft-side labels short, serialize a
 * machine-stable task reference for the model.
 * ------------------------------------------------------------------ */
const refTitles = new Map();
const lexiconListeners = new Set();
const escapeAttr = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function formatTaskDate(t) {
	if (!t?.dueDate) return "";
	const d = t.dueDate;
	if (t.isAllDay) return d.slice(0, 10);
	return d.slice(0, 16).replace("T", " ");
}
function formatPriority(p) {
	if (!p) return "";
	return p === 1 ? "低" : p === 3 ? "高" : p === 5 ? "紧急" : "中";
}

function createMentionSource() {
	const source = {
		trigger: "@",
		name: "滴答清单任务",
		order: -2000,
		showGroupTitle: true,
		async candidates(session, req) {
			let data;
			try {
				data = await api("/tasks", {
					method: "POST",
					body: JSON.stringify({ sessionId: session.sessionId, query: req.query ?? "" }),
				});
			} catch {
				return [];
			}
			const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
			for (const t of tasks) if (t?.id) refTitles.set(String(t.id), String(t.title ?? ""));
			return tasks.map((t) => ({
				name: String(t.title ?? "(无标题)"),
				description: [
					t.projectId === data.project?.id ? "" : `清单 ${data.project?.name ?? ""}`,
					formatTaskDate(t) ? `到期 ${formatTaskDate(t)}` : "",
					formatPriority(t.priority) ? `优先级${formatPriority(t.priority)}` : "",
				].filter(Boolean).join(" · ") || "未完成",
				value: String(t.id),
			}));
		},
		onPick(pick) {
			return {
				insert: {
					source: TASK_REF,
					ref: String(pick.candidate.value),
					label: "@" + String(pick.candidate.name),
					clipboardText: "@" + String(pick.candidate.name),
				},
			};
		},
		warm(session) {
			api("/tasks", { method: "POST", body: JSON.stringify({ sessionId: session.sessionId, query: "" }) }).catch(() => {});
		},
		lexicon() {
			const names = [...refTitles.values()].filter((x) => x && x.length > 0);
			return names.length > 0 ? names : undefined;
		},
		subscribeLexicon() {
			const listener = () => source.lexiconNotify?.();
			lexiconListeners.add(listener);
			return () => lexiconListeners.delete(listener);
		},
		codec: {
			clipboardText: (ref) => "@" + (refTitles.get(String(ref)) ?? String(ref)),
			serialize: async (ref) => {
				const title = refTitles.get(String(ref)) ?? "";
				const attrs = [`id="${String(ref)}"`];
				if (title) attrs.push(`title="${escapeAttr(title)}"`);
				return `<dida365-task ${attrs.join(" ")}>`;
			},
		},
	};
	source.lexiconNotify = () => {
		for (const listener of [...lexiconListeners]) listener();
	};
	return source;
}

/* ------------------------------------------------------------------ *
 * Settings card styles (DSH design tokens).
 * ------------------------------------------------------------------ */
const STYLE_TAG = "dsh-plugin-dida365-styles";
const CARD_CSS =
	".ddCard{display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary);font-family:Inter,var(--dsw-font-family);font-size:13px}\n" +
	".ddCard h3{margin:0 0 6px;font-size:13px;font-weight:600}\n" +
	".ddRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}\n" +
	".ddHint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;margin:2px 0 0}\n" +
	".ddInput{box-sizing:border-box;min-width:0;flex:1 1 240px;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg);color:var(--dsw-alias-label-primary);font:inherit}\n" +
	".ddInput:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}\n" +
	".ddSelect{box-sizing:border-box;min-width:0;flex:1 1 220px;height:30px;padding:0 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg);color:var(--dsw-alias-label-primary);font:inherit}\n" +
	".ddBtn{height:30px;padding:0 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;cursor:pointer;flex:none}\n" +
	".ddBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}\n" +
	".ddBtn:disabled{cursor:default;opacity:.5}\n" +
	".ddBtn.primary{background:var(--dsw-alias-state-business-primary);border-color:transparent;color:#fff}\n" +
	".ddStatus{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-tertiary);font-size:12px}\n" +
	".ddDot{width:8px;height:8px;border-radius:999px;background:var(--dsw-alias-label-tertiary);flex:none}\n" +
	".ddDot.ok{background:#2bb673}\n" +
	".ddDot.bad{background:#e5484d}\n" +
	".ddList{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}\n" +
	".ddWs{display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-interactive-bg)}\n" +
	".ddWsName{min-width:0;flex:1 1 140px}\n" +
	".ddWsTitle{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n" +
	".ddWsPath{color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n" +
	".ddErr{color:#e5484d;font-size:12px;margin-top:2px}";
if (typeof document !== "undefined" && document.getElementById(STYLE_TAG) === null) {
	const tag = document.createElement("style");
	tag.id = STYLE_TAG;
	tag.textContent = CARD_CSS;
	document.head.appendChild(tag);
}

/* ------------------------------------------------------------------ *
 * Settings card controller: shared snapshot + actions for the React card.
 * ------------------------------------------------------------------ */
function createCardController(scope) {
	const store = createStore({
		status: "loading", // loading | ready | saving
		scopeStatus: scope.getSnapshot().status,
		writable: scope.getSnapshot().writable,
		configured: false,
		connected: false,
		error: null,
		workspaces: [],
		projects: [],
		busy: false,
	});

	const refresh = async () => {
		try {
			const [status, workspaces, projects] = await Promise.all([
				api("/status"),
				api("/workspaces"),
				api("/projects"),
			]);
			store.set({
				...store.getSnapshot(),
				status: "ready",
				scopeStatus: scope.getSnapshot().status,
				writable: scope.getSnapshot().writable,
				configured: Boolean(status.configured),
				connected: Boolean(status.connected),
				error: status.error ?? null,
				workspaces: Array.isArray(workspaces.workspaces) ? workspaces.workspaces : [],
				projects: Array.isArray(projects.projects) ? projects.projects : [],
				busy: false,
			});
		} catch (error) {
			store.set({
				...store.getSnapshot(),
				status: "ready",
				error: String(error?.message ?? error),
				busy: false,
			});
		}
	};

	scope.subscribe(() => {
		store.set({ ...store.getSnapshot(), scopeStatus: scope.getSnapshot().status, writable: scope.getSnapshot().writable });
		void refresh();
	});
	void refresh();

	return {
		store,
		inject() {
			return {
				hooks: { dida365Card: store },
				actions: {
					saveToken: async (token) => {
						const snapshot = store.getSnapshot();
						store.set({ ...snapshot, busy: true, error: null });
						try {
							if (token && token.trim().length > 0) await scope.set("apiToken", token.trim());
							else await scope.unset("apiToken");
							await new Promise((r) => setTimeout(r, 600)); // let host reconfigure
							await refresh();
						} catch (error) {
							store.set({ ...store.getSnapshot(), error: String(error?.message ?? error), busy: false });
						}
					},
					clearToken: async () => {
						const snapshot = store.getSnapshot();
						store.set({ ...snapshot, busy: true, error: null });
						try {
							await scope.unset("apiToken");
							await new Promise((r) => setTimeout(r, 400));
							await refresh();
						} catch (error) {
							store.set({ ...store.getSnapshot(), error: String(error?.message ?? error), busy: false });
						}
					},
					bind: async (workspaceId, projectId) => {
						const snapshot = store.getSnapshot();
						store.set({ ...snapshot, busy: true, error: null });
						try {
							await api("/bind", { method: "POST", body: JSON.stringify({ workspaceId, projectId }) });
							await refresh();
						} catch (error) {
							store.set({ ...store.getSnapshot(), error: String(error?.message ?? error), busy: false });
						}
					},
					unbind: async (workspaceId) => {
						const snapshot = store.getSnapshot();
						store.set({ ...snapshot, busy: true, error: null });
						try {
							await api("/bind?workspaceId=" + encodeURIComponent(workspaceId), { method: "DELETE" });
							await refresh();
						} catch (error) {
							store.set({ ...store.getSnapshot(), error: String(error?.message ?? error), busy: false });
						}
					},
					refresh,
				},
			};
		},
	};
}

/* ------------------------------------------------------------------ *
 * Settings card component (receives hooks + actions from the slot).
 * ------------------------------------------------------------------ */
function DidaSettingsCard(props) {
	const state = props.useDida365Card((snapshot) => snapshot);
	const [tokenDraft, setTokenDraft] = React.useState("");
	const [projects, setProjects] = React.useState(null);
	React.useEffect(() => {
		api("/projects").then((r) => setProjects(Array.isArray(r.projects) ? r.projects : [])).catch(() => setProjects([]));
	}, []);
	const busy = state.busy || state.status === "loading";
	const disabled = state.scopeStatus !== "ready" || !state.writable || busy;
	const openProjects = (projects ?? state.projects).filter((p) => !p.closed);
	const allProjects = (projects ?? state.projects);

	return React.createElement("div", { className: "ddCard" },
		React.createElement("section", null,
			React.createElement("h3", null, "鉴权"),
			React.createElement("div", { className: "ddRow" },
				React.createElement("input", {
					className: "ddInput",
					type: "password",
					placeholder: "API 口令（Bearer Token，dp_ 开头）",
					value: tokenDraft,
					onChange: (e) => setTokenDraft(e.target.value),
					disabled: disabled,
					style: { fontFamily: "monospace" },
				}),
				React.createElement("button", {
					className: "ddBtn primary",
					disabled: disabled || tokenDraft.trim().length === 0,
					onClick: () => { void props.actions.saveToken(tokenDraft).then(() => setTokenDraft("")); },
				}, "保存"),
				state.configured ? React.createElement("button", {
					className: "ddBtn",
					disabled: disabled,
					onClick: () => { void props.actions.clearToken(); },
				}, "清除") : null,
			),
			React.createElement("div", { className: "ddStatus" },
				React.createElement("span", { className: "ddDot " + (state.configured ? (state.connected ? "ok" : "bad") : "") }),
				state.configured
					? (state.connected ? "已连接滴答清单 MCP" : "未连接：" + (state.error ?? "等待重连"))
					: "未配置 API 口令（可在滴答清单网页版「设置 → 账户与安全 → API 口令」中创建）",
			),
			React.createElement("p", { className: "ddHint" }, "Token 仅保存在本机 DSH 设置中，不会回传给客户端页面。"),
		),
		React.createElement("section", null,
			React.createElement("h3", null, "工作区绑定清单"),
			React.createElement("p", { className: "ddHint" }, "每个工作区可绑定一个滴答清单清单。绑定后，在该工作区会话中输入 @ 即可从清单中选择任务，agent 可用 mcp__dida365__* 工具操作任务。"),
			state.workspaces.length === 0
				? React.createElement("p", { className: "ddHint" }, "暂无工作区。")
				: React.createElement("ul", { className: "ddList" },
					state.workspaces.map((ws) => {
						const bindingProjectId = ws.binding?.projectId ?? "";
						const boundName = ws.binding?.projectName ?? "";
						return React.createElement("li", { key: ws.id, className: "ddWs" },
							React.createElement("div", { className: "ddWsName" },
								React.createElement("div", { className: "ddWsTitle" }, ws.title),
								React.createElement("div", { className: "ddWsPath" }, ws.path),
							),
							React.createElement(
								"select",
								{
									className: "ddSelect",
									value: bindingProjectId,
									disabled: disabled || !state.configured,
									onChange: (e) => {
										const value = e.target.value;
										if (value === "") void props.actions.unbind(ws.id);
										else void props.actions.bind(ws.id, value);
									},
									title: boundName || (bindingProjectId ? bindingProjectId : "选择要绑定的清单"),
								},
								React.createElement("option", { value: "" }, "— 未绑定 —"),
								allProjects.map((p) =>
									React.createElement("option", { key: p.id, value: p.id },
										(p.closed ? "（已归档）" : "") + p.name + (p.id === "inbox" ? "（收件箱）" : "")
									)
								)
							),
						);
					}),
				),
		),
		state.error ? React.createElement("div", { className: "ddErr" }, "错误：" + state.error) : null,
	);
}

/* ------------------------------------------------------------------ *
 * Plugin body.
 * ------------------------------------------------------------------ */
export const inject = ["slots", "locale", "inputTriggers", "settingsScope"];

export function apply(ctx) {
	/* locale strings (settings shell reads labels through slot registration) */
	try {
		ctx.locale?.register?.(NS, {
			zh: { title: "滴答清单" },
			en: { title: "DIDA365" },
		});
	} catch { /* locale optional */ }

	/* settings card */
	let card;
	try {
		const settingsScope = ctx.settingsScope?.bind({ namespace: NS });
		if (settingsScope) {
			card = createCardController(settingsScope);
			ctx.slots.inject("settings.plugin.item", function* () {
				yield ctx.slots.register(
					{ name: "settings.plugin.item", key: NS, locale: NS, inject: () => card.inject() },
					DidaSettingsCard
				);
			});
		}
	} catch (error) {
		console.error("[dsh-plugin-dida365] settings card init failed:", error);
	}

	/* @mention trigger source */
	try {
		if (ctx.inputTriggers) {
			const disposeSource = ctx.inputTriggers.registerSource(createMentionSource());
			ctx.effect?.(() => disposeSource, "dida365.mentionSource");
		} else {
			console.warn("[dsh-plugin-dida365] inputTriggers service unavailable — @mention disabled");
		}
	} catch (error) {
		console.error("[dsh-plugin-dida365] mention source init failed:", error);
	}
}

export default { apply, inject };