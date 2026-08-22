/**
 * Pure parsing helpers shared by the host half and tests. No dependencies.
 *
 * The dida365 MCP server returns payloads as concatenated pretty-printed JSON
 * objects inside text blocks: list_projects emits one object per line,
 * get_project_with_undone_tasks emits a single blob `{project, tasks, columns}`.
 * A brace-depth tracker with string escaping splits them robustly.
 */

/** Split a text stream of concatenated JSON objects into parsed values. */
export function splitJsonObjects(text) {
	if (typeof text !== "string") return [];
	const trimmed = text.trim();
	if (trimmed.length === 0) return [];
	/* whole-response JSON arrays (defensive; the server currently emits
	 * concatenated objects, but accepting an array keeps us robust) */
	if (trimmed.startsWith("[")) {
		try {
			const value = JSON.parse(trimmed);
			if (Array.isArray(value)) return value;
		} catch {
			/* fall through to the object splitter */
		}
	}
	const out = [];
	let buf = "";
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (const ch of text) {
		buf += ch;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) {
				const trimmed = buf.trim();
				if (trimmed.length > 0) {
					try {
						out.push(JSON.parse(trimmed));
					} catch {
						/* skip malformed segment */
					}
				}
				buf = "";
			}
		}
	}
	return out;
}

/** Extract model-visible text from an MCP content block array. */
export function extractText(content) {
	if (!Array.isArray(content)) return JSON.stringify(content);
	const parts = [];
	for (const block of content) {
		if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		} else if (block && typeof block === "object" && block.type === "image") {
			parts.push("[image result]");
		} else {
			parts.push("[unsupported MCP content block]");
		}
	}
	return parts.join("\n");
}

/** Filter + shape undone tasks for mention candidates. */
export function shapeMentionTasks(tasks, projectId, query, limit = 50, scanLimit = 300) {
	if (!Array.isArray(tasks)) return [];
	const q = typeof query === "string" ? query.trim().toLowerCase() : "";
	const filtered = (q.length === 0 ? tasks : tasks.filter((t) => String(t?.title ?? "").toLowerCase().includes(q)))
		.slice(0, scanLimit)
		.map((t) => ({
			id: String(t?.id ?? ""),
			title: String(t?.title ?? ""),
			projectId: String(t?.projectId ?? projectId ?? ""),
			priority: t?.priority ?? 0,
			dueDate: t?.dueDate ?? null,
			isAllDay: t?.isAllDay ?? false,
			status: t?.status ?? 0,
		}))
		.slice(0, limit);
	return filtered;
}