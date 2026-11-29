// Protocol 3 through the SDK's fake host, which checks what ToolBelt checks: every message is
// valid and every render uses only declared action and form ids. The plugin runs in this process
// against the fake running-core (test/fixtures/fake-core), a temporary home and data folder, so
// no real process is looked at, started or stopped. Actions that reach terminals (restart, jump,
// start) are never sent.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHost } from "@toolbelt/sdk/testing";
import { PERSON } from "@toolbelt/sdk";

const root = mkdtempSync(join(tmpdir(), "processes-protocol-"));
const env = {
	HOME: join(root, "home"),
	TOOLBELT_PS_HOME: join(root, "home"),
	T3CODE_HOME: join(root, "t3"),
	TOOLBELT_DATA_DIR: join(root, "data"),
	RUNNING_CORE_SCRIPT: join(import.meta.dir, "fixtures/fake-core/serve.ts"),
	FAKE_CORE_LOG: join(root, "core.log"),
};
const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
let host: ReturnType<typeof fakeHost>;
const SCREENS = ["screen:processes", "screen:kept", "screen:settings", "quick"];
const AGENT = "agent:test";

beforeAll(async () => {
	for (const dir of [env.HOME, env.TOOLBELT_DATA_DIR]) mkdirSync(dir, { recursive: true });
	Object.assign(process.env, env);
	// The plugin reads its environment when it loads.
	const { definition } = await import("../src/plugin");
	host = fakeHost(definition);
	await host.hello();
	for (const surface of SCREENS) await host.open(surface);
	// The first snapshot arrives after the first render.
	for (let i = 0; i < 100 && !rowsOf("screen:processes").length; i++) await Bun.sleep(20);
});

afterAll(async () => {
	host.send({ type: "shutdown" });
	await host.idle();
	host.close();
	for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	rmSync(root, { recursive: true, force: true });
});

const tree = (surface: string, instance?: string) => host.tree(surface, instance) as any;
const table = (surface: string, instance?: string) => tree(surface, instance)?.children?.find((c: any) => c.type === "table");
function rowsOf(surface: string): any[] {
	const all: any[] = [];
	const walk = (rows: any[] = []) => rows.forEach((r) => (all.push(r), walk(r.children)));
	walk(table(surface)?.rows);
	return all;
}

describe("declarations", () => {
	test("the manifest's surfaces render with only declared ids, and every message is valid", () => {
		for (const surface of SCREENS) expect(tree(surface)).toBeDefined();
		expect(rowsOf("screen:processes").map((r) => r.id)).toContain("101");
		expect(rowsOf("screen:kept").map((r) => r.id)).toEqual(["0"]);
		expect(host.rejected).toEqual([]);
		expect(host.invalid).toEqual([]);
	});

	test("each action says what it does", () => {
		const effect = (id: string) => host.declarations.actions[id]?.effect;
		for (const id of ["restart", "start", "start-in", "focus", "focus-kept", "open", "t3-open", "reveal-kept", "tui-install"]) expect(effect(id)).toBe("external");
		for (const id of ["stop", "kill", "forget", "tui-remove"]) expect(effect(id)).toBe("destructive");
		for (const id of ["keep-save", "up", "down", "undo-forget"]) expect(effect(id)).toBe("write");
		for (const id of ["output", "why", "keep", "edit", "edit-kept", "copy", "add-kept", "output-copy", "tui-check", "copy-init"]) expect(effect(id)).toBe("view");
		expect(host.declarations.forms).toEqual({ keep: { effect: "view", agent: false }, "output-source": { effect: "view", agent: false }, settings: { effect: "write" } });
	});

	test("the person's dialogs and what runs in their terminals or shell setup are never an agent's", async () => {
		const agentOnly = (id: string) => host.declarations.actions[id]?.agent;
		for (const id of ["output", "keep", "edit-kept", "edit", "add-kept", "output-copy", "keep-save", "start", "start-in", "restart", "tui-install", "tui-remove"]) expect(agentOnly(id)).toBe(false);
		for (const id of ["focus", "open", "copy", "why", "stop", "kill", "forget", "up", "down"]) expect(agentOnly(id)).toBeUndefined();
		// The handler agrees: another instance's event for a dialog isn't handled and opens nothing.
		for (const [name, payload] of [["keep", { rowId: "101" }], ["output", { rowId: "101" }], ["add-kept", {}]] as const) {
			const r = await host.event(name === "add-kept" ? "screen:kept" : "screen:processes", name, payload, { instance: "agent:s1:processes", origin: "agent", agent: "Claude Code" });
			expect(r).toMatchObject({ handled: false });
		}
		expect((tree("screen:processes") as { dialog?: unknown }).dialog).toBeUndefined();
	});
});

describe("events and results", () => {
	test("copying a row's command line tags the clipboard text and toast with the event", async () => {
		const r = await host.event("screen:processes", "copy", { rowId: "101" });
		expect(r).toMatchObject({ handled: true });
		expect(r.clipboard).toEqual(["cd /w/web && bun run dev"]);
		expect(r.toasts.map((t) => t.text)).toEqual(["Copied — paste it in a terminal"]);
	});

	test("Peek opens a dialog the fake host accepts, and Copy all and closing it are handled", async () => {
		expect(await host.event("screen:processes", "output", { rowId: "101" })).toMatchObject({ handled: true });
		expect(tree("screen:processes").dialog?.id).toBe("output");
		expect(host.rejected).toEqual([]);
		expect((await host.event("screen:processes", "output-copy", { dialog: "output" })).toasts.map((t) => t.text)).toEqual(["Output copied"]);
		expect(await host.event("screen:processes", "dialog-close", { dialog: "output" })).toMatchObject({ handled: true });
		expect(tree("screen:processes").dialog).toBeUndefined();
	});

	test("Keep… edits a draft and Keep saves it", async () => {
		await host.event("screen:processes", "keep", { rowId: "101" });
		expect(tree("screen:processes").dialog?.id).toBe("keep");
		expect(await host.event("screen:processes", "field", { form: "keep", field: "name", value: "web" })).toMatchObject({ handled: true });
		const r = await host.event("screen:processes", "keep-save", { dialog: "keep" });
		expect(r).toMatchObject({ handled: true });
		expect(r.toasts.map((t) => t.text)).toEqual(["Kept"]);
		expect(tree("screen:processes").dialog).toBeUndefined();
	});

	test("Forget offers Undo, a declared toast action that puts the command back", async () => {
		const r = await host.event("screen:kept", "forget", { rowId: "0" });
		expect(r.toasts[0]).toMatchObject({ text: "Forgot “web”", action: { id: "undo-forget" } });
		const undo = await host.event("toast", "undo-forget", r.toasts[0]!.action!.payload);
		expect(undo).toMatchObject({ handled: true });
		expect(undo.toasts.map((t) => t.text)).toEqual(["Restored “web”"]);
	});

	test("stopping a fake job is handled; a row that's gone, or an unknown event, isn't", async () => {
		expect((await host.event("screen:processes", "stop", { rowId: "101" })).toasts.map((t) => t.text)).toEqual(["Stopped bun run dev"]);
		expect(await host.event("screen:processes", "stop", { rowId: "999" })).toMatchObject({ handled: false });
		expect(await host.event("screen:kept", "forget", { rowId: "7" })).toMatchObject({ handled: false });
		expect(await host.event("screen:processes", "nonsense")).toMatchObject({ handled: false });
	});

	test("the plugin's own sort and the default terminal are handled", async () => {
		expect(await host.event("screen:processes", "sort", { table: "processes", key: "cpu", desc: true })).toMatchObject({ handled: true });
		expect(await host.event("screen:settings", "field", { form: "settings", field: "terminal", value: "terminal" })).toMatchObject({ handled: true });
		expect(await host.event("screen:settings", "field", { form: "settings", field: "terminal", value: "no-such-terminal" })).toMatchObject({ handled: false });
	});
});

describe("instances", () => {
	test("dialogs are the person's: an agent instance can't open one, and closing it leaves the person's", async () => {
		await host.open("screen:kept", AGENT);
		expect(await host.event("screen:kept", "add-kept", undefined, { instance: AGENT, origin: "agent" })).toMatchObject({ handled: false });
		expect(tree("screen:kept").dialog).toBeUndefined();

		await host.event("screen:kept", "add-kept");
		expect(tree("screen:kept").dialog?.id).toBe("keep");
		expect(tree("screen:kept", AGENT).dialog).toBeUndefined();
		await host.closeInstance("screen:kept", AGENT);
		expect(host.context.open.has("screen:kept")).toBe(true);
		host.context.invalidate();
		await host.idle();
		expect(tree("screen:kept").dialog?.id).toBe("keep");

		// Closing the person's screen closes its dialog.
		await host.closeInstance("screen:kept");
		await host.open("screen:kept");
		expect(tree("screen:kept").dialog).toBeUndefined();
		expect(host.rejected).toEqual([]);
	});

	test("app and system services' ports are probed only while a view shows them", async () => {
		const asked = () => readFileSync(env.FAKE_CORE_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l).probeApps as boolean);
		/** Waits for a new snapshot that asks `probeApps` (a poll already on its way may ask the old value). */
		const until = async (probeApps: boolean) => {
			const n = asked().length;
			for (let i = 0; i < 250 && !asked().slice(n).includes(probeApps); i++) await Bun.sleep(20);
			return asked().slice(n).at(-1);
		};
		const appRow = (instance?: string) => {
			const all: any[] = [];
			const walk = (rows: any[] = []) => rows.forEach((r) => (all.push(r), walk(r.children)));
			walk(table("screen:processes", instance)?.rows);
			return all.find((r) => r.id === "103");
		};
		const SERVICES = { controls: { "process-scope": "services" } }, WORK = { controls: { "process-scope": "work" } };
		// Your Work hides them, so so far nothing asked.
		expect(asked().length).toBeGreaterThan(0);
		expect(asked().every((x) => !x)).toBe(true);
		// Showing them probes them right away; their port answered HEAD with web unknown, so it opens, by its address.
		await host.setView("screen:processes", PERSON, SERVICES);
		for (let i = 0; i < 100 && !appRow()?.actions?.includes("open"); i++) await Bun.sleep(20);
		expect(asked().at(-1)).toBe(true);
		expect(appRow()?.actions).toContain("open");
		expect(appRow()?.targets?.open?.[0]).toMatchObject({ id: "http://127.0.0.1:5000/", label: "127.0.0.1:5000" });
		await host.setView("screen:processes", PERSON, WORK);
		expect(await until(false)).toBe(false);
		// An agent's view counts while it's open.
		await host.open("screen:processes", AGENT, SERVICES);
		expect(await until(true)).toBe(true);
		await host.closeInstance("screen:processes", AGENT);
		expect(await until(false)).toBe(false);
		expect(host.rejected).toEqual([]);
	});
});
