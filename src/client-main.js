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
 *    binding). Picking one inserts a reference; on submit the codec keeps
 *    `@标题` as the model-facing text (matching the official file/session
 *    mention path), so the draft, the sent message, and the model all show
 *    the same clean mention. The agent resolves task ids through the
 *    mcp__dida365__* tools / dida365_bound_list.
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
		/* Internal registry name: insert.source and the submit-time codec
		 * lookup (serializeReference) match on this exact name, so it must
		 * stay stable and equal to TASK_REF. The user-visible group heading
		 * is rendered per-candidate via `section` instead. */
		name: "dida365-tasks",
		order: -2000,
		showGroupTitle: false,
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
				section: "滴答清单任务",
				description: [
					t.projectId === data.project?.id ? "" : `清单 ${data.project?.name ?? ""}`,
					formatTaskDate(t) ? `到期 ${formatTaskDate(t)}` : "",
					formatPriority(t.priority) ? `优先级${formatPriority(t.priority)}` : "",
				].filter(Boolean).join(" · ") || "未完成",
				value: String(t.id),
			}));
		},
		onPick(pick) {
			/* The pipeline replaces the trigger token span ("@…") with the label,
			 * so the label must NOT carry the '@' prefix (matching the official
			 * file/session reference source); the @ surfaced in the draft comes
			 * from the trigger token itself. */
			return {
				insert: {
					source: TASK_REF,
					ref: String(pick.candidate.value),
					label: String(pick.candidate.name),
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
			/* Submit 时序列化为模型可见形式。跟随官方 @文件/@会话 的做法：
			 * 保留用户看到的 @标题 文本本身，不引入 XML 标签；任务 id 由
			 * agent 通过 dida365_bound_list / search_task 按标题定位。 */
			serialize: async (ref) => {
				const title = refTitles.get(String(ref)) ?? "";
				return "@" + (title || String(ref));
			},
		},
	};
	source.lexiconNotify = () => {
		for (const listener of [...lexiconListeners]) listener();
	};
	return source;
}

/* ------------------------------------------------------------------ *
 * Settings card styles — same visual language as the official plugin
 * cards (settings-plugins PluginCard / fields): collapsible card with
 * disclosure header, field rows with badges, DSH design tokens.
 * ------------------------------------------------------------------ */
const STYLE_TAG = "dsh-plugin-dida365-styles";
const CARD_CSS =
	/* card shell (mirrors PluginCard.module.css) */
	".ddCard{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:12px;list-style:none;transition:border-color .16s,background .16s;color:var(--dsw-alias-label-primary);font-family:Inter,var(--dsw-font-family)}\n" +
	".ddCard:hover{border-color:var(--dsw-alias-label-dimmed)}\n" +
	".ddCardOpen{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-label-dimmed)}\n" +
	".ddCardHeader{appearance:none;width:100%;font:inherit;color:inherit;text-align:left;cursor:pointer;background:0 0;border:0;border-radius:12px;align-items:center;gap:12px;padding:14px 16px;display:flex}\n" +
	".ddCardHeader:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}\n" +
	".ddCardHeadText{flex-direction:column;flex:1;gap:4px;min-width:0;display:flex}\n" +
	".ddCardName{color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:1.4}\n" +
	".ddCardDesc{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:1.5}\n" +
	".ddChevron{color:var(--dsw-alias-label-tertiary);flex:none;transition:transform .16s}\n" +
	".ddChevronOpen{transform:rotate(180deg)}\n" +
	".ddCardBody{border-top:1px solid var(--dsw-alias-border-l2);flex-direction:column;margin:0 16px;padding-bottom:8px;display:flex}\n" +
	/* field rows (mirrors fields.module.css) */
	".ddField{flex-direction:column;gap:8px;padding:12px 0;display:flex}\n" +
	".ddField+.ddField{border-top:1px solid var(--dsw-alias-border-l2)}\n" +
	".ddFieldHead{display:flex;align-items:center;gap:8px}\n" +
	".ddFieldLabel{min-width:0;color:var(--dsw-alias-label-primary);flex:1;font-size:13px;font-weight:500;line-height:1.5}\n" +
	".ddBadge{white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px}\n" +
	".ddBadgeMuted{white-space:nowrap;color:var(--dsw-alias-label-tertiary);border-radius:999px;padding:1px 8px;font-size:11px;line-height:17px}\n" +
	".ddRow{display:flex;align-items:center;gap:8px}\n" +
	".ddInput,.ddSelect{box-sizing:border-box;min-width:0;height:34px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.5}\n" +
	".ddInput{flex:1 1 240px}\n" +
	".ddInput:focus-visible,.ddSelect:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none}\n" +
	".ddInput:disabled,.ddSelect:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}\n" +
	".ddSelect{flex:1 1 260px;max-width:340px;color-scheme:light;text-overflow:ellipsis}\n" +
	".ddBtn{appearance:none;font:inherit;cursor:pointer;border:1px solid transparent;border-radius:8px;padding:5px 14px;font-size:13px;line-height:1.5;flex:none}\n" +
	".ddBtn.primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}\n" +
	".ddBtn.primary:hover:not(:disabled){opacity:.92}\n" +
	".ddBtn.ghost{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:0 0}\n" +
	".ddBtn.ghost:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed)}\n" +
	".ddBtn:disabled{opacity:.4;cursor:default}\n" +
	".ddBtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}\n" +
	".ddHint{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.5}\n" +
	".ddErr{color:var(--dsw-alias-label-error);margin:0;font-size:12px;line-height:1.5}\n" +
	/* workspace rows */
	".ddWsList{flex-direction:column;gap:8px;margin:2px 0 0;padding:0;list-style:none;display:flex}\n" +
	".ddWs{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-3)}\n" +
	".ddWsName{min-width:0;flex:1 1 150px}\n" +
	".ddWsTitle{font-size:13px;font-weight:500;line-height:1.5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n" +
	".ddWsPath{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}";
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
		toolsRegistered: 0,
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
				toolsRegistered: Number(status.toolsRegistered ?? 0),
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
 * Collapsible card matching the official plugin configuration cards:
 * disclosure header (name + description + chevron) opening a body with
 * field rows; the API token is a write-only password field and every
 * workspace gets a list-binding dropdown.
 * ------------------------------------------------------------------ */
function DidaSettingsCard(props) {
	const state = props.useDida365Card((snapshot) => snapshot);
	const [open, setOpen] = React.useState(false);
	const [tokenDraft, setTokenDraft] = React.useState("");
	const [projects, setProjects] = React.useState(null);
	React.useEffect(() => {
		api("/projects").then((r) => setProjects(Array.isArray(r.projects) ? r.projects : [])).catch(() => setProjects([]));
	}, []);
	const busy = state.busy || state.status === "loading";
	const disabled = state.scopeStatus !== "ready" || !state.writable || busy;
	const allProjects = projects ?? state.projects;

	const header = React.createElement("button", {
		type: "button",
		className: "ddCardHeader",
		"aria-expanded": open,
		"aria-label": (open ? "收起设置" : "展开设置") + ": 滴答清单",
		onClick: () => setOpen(!open),
	},
		React.createElement("span", { className: "ddCardHeadText" },
			React.createElement("span", { className: "ddCardName" }, "滴答清单"),
			React.createElement("span", { className: "ddCardDesc" }, "API 口令与工作区清单绑定。"),
		),
		React.createElement("svg", {
			className: "ddChevron" + (open ? " ddChevronOpen" : ""),
			width: "14", height: "14", viewBox: "0 0 14 14", "aria-hidden": "true",
		},
			React.createElement("path", { d: "M11.8486 5.5L11.4238 5.92383L8.69727 8.65137C8.44157 8.90706 8.21562 9.13382 8.01172 9.29785C7.79912 9.46883 7.55595 9.61756 7.25 9.66602C7.08435 9.69222 6.91565 9.69222 6.75 9.66602C6.44405 9.61756 6.20088 9.46883 5.98828 9.29785C5.78438 9.13382 5.55843 8.90706 5.30273 8.65137L2.57617 5.92383L2.15137 5.5L3 4.65137L3.42383 5.07617L6.15137 7.80273C6.42595 8.07732 6.59876 8.24849 6.74023 8.3623C6.87291 8.46904 6.92272 8.47813 6.9375 8.48047C6.97895 8.48703 7.02105 8.48703 7.0625 8.48047C7.07728 8.47813 7.12709 8.46904 7.25977 8.3623C7.40124 8.24849 7.57405 8.07732 7.84863 7.80273L10.5762 5.07617L11 4.65137L11.8486 5.5Z", fill: "currentColor" }),
		),
	);

	if (!open) return React.createElement("li", { className: "ddCard" }, header);

	const connectionHint = !state.configured
		? "未配置 API 口令（可在滴答清单网页版「设置 → 账户与安全 → API 口令」创建，以 dp_ 开头）。Token 仅保存在本机 DSH 设置中，不会回传给客户端页面。"
		: state.connected
			? `已连接滴答清单 MCP，${state.toolsRegistered} 个工具可用（mcp__dida365__*）。`
			: "未连接：" + (state.error ?? "等待重连");

	return React.createElement("li", { className: "ddCard ddCardOpen" },
		header,
		React.createElement("div", { className: "ddCardBody" },
			/* 鉴权 */
			React.createElement("div", { className: "ddField" },
				React.createElement("div", { className: "ddFieldHead" },
					React.createElement("label", { className: "ddFieldLabel", htmlFor: "dida365-api-token" }, "API 口令（Bearer Token）"),
					React.createElement("span", { className: state.configured ? "ddBadge" : "ddBadgeMuted" }, state.configured ? "已配置" : "未配置"),
				),
				React.createElement("div", { className: "ddRow" },
					React.createElement("input", {
						id: "dida365-api-token",
						className: "ddInput",
						type: "password",
						autoComplete: "off",
						placeholder: "以 dp_ 开头",
						value: tokenDraft,
						onChange: (e) => setTokenDraft(e.target.value),
						disabled: disabled,
						style: { fontFamily: "monospace" },
					}),
					React.createElement("button", {
						type: "button",
						className: "ddBtn primary",
						disabled: disabled || tokenDraft.trim().length === 0,
						onClick: () => { void props.actions.saveToken(tokenDraft).then(() => setTokenDraft("")); },
					}, "保存"),
					state.configured ? React.createElement("button", {
						type: "button",
						className: "ddBtn ghost",
						disabled: disabled,
						onClick: () => { void props.actions.clearToken(); },
					}, "清除") : null,
				),
				React.createElement("p", { className: "ddHint" }, connectionHint),
			),
			/* 工作区绑定 */
			React.createElement("div", { className: "ddField" },
				React.createElement("div", { className: "ddFieldHead" },
					React.createElement("span", { className: "ddFieldLabel" }, "工作区绑定清单"),
					React.createElement("span", { className: "ddBadgeMuted" }, `${state.workspaces.filter((ws) => ws.binding).length}/${state.workspaces.length} 已绑定`),
				),
				React.createElement("p", { className: "ddHint" }, "每个工作区绑定一个滴答清单清单。绑定后，在该工作区会话中输入 @ 即可从清单中选择任务，agent 可用 mcp__dida365__* 工具操作任务。"),
				state.workspaces.length === 0
					? React.createElement("p", { className: "ddHint" }, "暂无工作区。")
					: React.createElement("ul", { className: "ddWsList" },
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
									),
								),
							);
						}),
					),
			),
			state.error ? React.createElement("p", { className: "ddErr" }, "错误：" + state.error) : null,
		),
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