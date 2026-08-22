/**
 * dsh-plugin-dida365 tests.
 *
 *  - unit tests for the pure parsing/shaping helpers (no network);
 *  - live smoke tests against the dida365 MCP server when DIDA_TOKEN is set:
 *    list projects, fetch a bound list's undone tasks, and a self-cleaning
 *    write round-trip (create → complete → delete a temporary task).
 */
import assert from "node:assert/strict";
import { extractText, shapeMentionTasks, splitJsonObjects } from "../src/parse.js";

/* ---------------------------------------------------------------- unit */
{
	const payload = [
		'{ "id": "a", "name": "甲", "closed": true }',
		'{ "id": "b", "name": "乙" }',
	].join("\n");
	assert.deepEqual(splitJsonObjects(payload), [
		{ id: "a", name: "甲", closed: true },
		{ id: "b", name: "乙" },
	]);
	/* nested braces + strings with braces */
	const tricky = '{ "title": "a } b", "items": [ { "x": 1 } ] }\n{ "t": "\\"quoted\\"" }';
	const parsed = splitJsonObjects(tricky);
	assert.equal(parsed.length, 2);
	assert.deepEqual(parsed[0], { title: "a } b", items: [{ x: 1 }] });
	assert.deepEqual(parsed[1], { t: '"quoted"' });
	/* array payload (whole-response JSON) */
	assert.deepEqual(splitJsonObjects('[{"id":"x"}]'), [{ id: "x" }]);
	/* garbage tolerant */
	assert.deepEqual(splitJsonObjects("not json {{{"), []);
}

{
	const shaped = shapeMentionTasks(
		[
			{ id: "1", title: "买牛奶", dueDate: "2026-01-02T03:00:00.000+0000", priority: 3 },
			{ id: "2", title: "写周报", priority: 0 },
		],
		"inbox",
		"牛奶"
	);
	assert.equal(shaped.length, 1);
	assert.equal(shaped[0].id, "1");
	assert.equal(shaped[0].projectId, "inbox");
	const all = shapeMentionTasks([{ id: "1", title: "买牛奶" }], "p1", "", 50, 300);
	assert.equal(all.length, 1);
}

{
	assert.equal(extractText([{ type: "text", text: "hello" }, { type: "image", data: "x" }]), "hello\n[image result]");
	assert.equal(extractText(null), "null");
}

console.log("unit tests ok");

/* ------------------------------------------------------------- live MCP */
const token = process.env.DIDA_TOKEN;
if (token && token.length > 0) {
	const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
	const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
	const { CallToolResultSchema, ListToolsResultSchema } = await import("@modelcontextprotocol/sdk/types.js");

	const client = new Client({ name: "dsh-plugin-dida365-test", version: "0.0.1" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL("https://mcp.dida365.com"), {
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
	});
	const call = async (name, args) =>
		client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema);
	const textOf = (r) => extractText(r.content);

	await client.connect(transport);
	console.log("mcp connected");

	const tools = await client.request({ method: "tools/list" }, ListToolsResultSchema);
	assert.ok(tools.tools.length > 20, `expected a healthy tool list, got ${tools.tools.length}`);

	const projects = splitJsonObjects(textOf(await call("list_projects", {})));
	assert.ok(projects.length > 0, "list_projects returned no projects");
	const inbox = projects.find((p) => p.id === "inbox");
	assert.ok(inbox, "inbox project present");
	console.log(`projects: ${projects.length}, open: ${projects.filter((p) => !p.closed).length}, inbox: yes`);

	const undone = splitJsonObjects(textOf(await call("get_project_with_undone_tasks", { project_id: "inbox" })));
	const projectPayload = undone.find((o) => o && typeof o === "object" && Array.isArray(o.tasks));
	assert.ok(projectPayload, "undone tasks payload parsed");
	console.log(`inbox undone tasks: ${projectPayload.tasks.length}`);

	/* write round-trip: create → complete → delete (self-cleaning) */
	const stamp = `dsh-plugin-dida365 测试任务 ${Date.now()}`;
	const created = await call("create_task", {
		task: { title: stamp, projectId: "inbox", content: "plugin e2e smoke", priority: 1 },
	});
	const createdText = textOf(created);
	assert.ok(createdText.length > 0, "create_task returned output");
	/* task id appears in the created payload text */
	const idMatch = createdText.match(/"id"\s*:\s*"([0-9a-fA-F]{20,})"/);
	assert.ok(idMatch, `could not extract created task id from: ${createdText.slice(0, 300)}`);
	const taskId = idMatch[1];
	console.log(`created task ${taskId}`);

	const done = await call("complete_task", { project_id: "inbox", task_id: taskId });
	assert.ok(!done.isError, "complete_task ok");
	const del = await call("delete_task", { project_id: "inbox", task_id: taskId });
	assert.ok(!del.isError, "delete_task ok");
	console.log("write round-trip (create/complete/delete) ok");

	await client.close();
	console.log("live MCP tests ok");
} else {
	console.log("DIDA_TOKEN not set — live MCP tests skipped");
}

console.log("all tests passed");