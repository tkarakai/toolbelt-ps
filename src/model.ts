import { asset } from "@toolbelt/sdk";
// How the process list is organized — a port of running's (src/ui/App.tsx, and
// mac/…/Model/Grouping.swift): sections by where jobs run (terminal app, tmux pane, detached),
// then the folder each job was started in (with its git branch), then jobs. A job's processes,
// and jobs started from it, nest under it. Sorting applies at every level. Pure functions, so
// test/processes-model.test.ts can check them.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { LINE_LIMITS, type Cell, type DetailItem, type Dot, type Hue, type Line, type Row, type Tag, type Target, type Tone } from "@toolbelt/sdk";
import { search, type Search } from "@toolbelt/sdk/search";
import { agentById, detectAgent, type AgentKind } from "./agents";
import type { Agent, Listen, Member, Probe, ProcRow, Snapshot, SortKey } from "./core";
import { isT3, type T3Thread } from "./t3code";

const home = homedir();
export const tildify = (p: string) => (p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p);
export const dur = (s: number) =>
	s < 60 ? `${Math.floor(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
export const mem = (kb: number) => (kb > 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);
export const displayName = (r: ProcRow) => r.agent?.title || r.command || r.argvCommand;
export const sectionLabel = (where: string) => (where === "detached" ? "Detached" : where || "Unknown");

/** "working", "idle 12m" — like running's agent rows. `lastActive` is epoch ms (or s). */
export function agentState(a: Agent, now = Date.now()) {
	if (a.status === "working") return "working";
	if (a.status === "new") return "new";
	if (!a.lastActive) return "idle";
	const ms = a.lastActive > 1e12 ? a.lastActive : a.lastActive * 1000;
	return `idle ${dur(Math.max(0, (now - ms) / 1000))}`;
}
/**
 * The part of a path that names the project: the folder after a collection of projects
 * ("toolbelt" in ~/dev/projects/toolbelt/src and ~/worktrees/toolbelt/t3-1234), else the last
 * folder.
 * Collections can nest (~/dev/projects/…): the project is after the innermost one in a row.
 */
export const COLLECTIONS = new Set(["workspaces", "workspace", "projects", "project", "worktrees", "worktree", "repos", "repo", "repositories", "code", "dev", "developer", "development", "git", "github", "gitlab", "sites", "work", "clones", "checkouts", "sandbox", "playground", "experiments", "src"]);
export function projectPart(path: string): string | undefined {
	const parts = path.split("/").filter((p) => p && p !== "~");
	for (let i = 0; i < parts.length - 1; i++) {
		if (!COLLECTIONS.has(parts[i].toLowerCase())) continue;
		if (COLLECTIONS.has(parts[i + 1].toLowerCase()) && i + 2 < parts.length) continue; // nested: look further
		return parts[i + 1];
	}
	return parts.at(-1);
}

/** Heavy use, worth noticing: CPU % (100 = one core busy) and resident memory (KB). */
export const cpuTone = (cpu: number): Tone => (cpu >= 100 ? "danger" : cpu >= 50 ? "warning" : "default");
export const memTone = (kb: number): Tone => (kb >= 4 * 1024 * 1024 ? "danger" : kb >= 1024 * 1024 ? "warning" : "default");

/** paused / zombie / waiting on disk, from ps's STAT. */
export const stateLabel = (stat: string) => (stat.includes("Z") ? "zombie" : stat.includes("T") ? "paused" : stat.startsWith("D") ? "waiting on disk" : "");

/** The app bundle an executable lives in (the outermost `.app`), if any. */
export const bundleOf = (exe?: string) => exe?.match(/^(.*?\.app)(\/|$)/)?.[1];

const KNOWN_APPS = ["/Applications", "/System/Applications", "/System/Applications/Utilities", `${home}/Applications`];
const appByName = new Map<string, string | undefined>();
/** Where an app called `name` is installed (cached), for terminal sections' icons. */
export function findApp(name: string): string | undefined {
	if (!appByName.has(name)) appByName.set(name, KNOWN_APPS.map((d) => `${d}/${name}.app`).find((p) => existsSync(p)));
	return appByName.get(name);
}

/** The icon for a section: the app it is (or runs in), else a symbol. */
function sectionIcon(where: string, rows: ProcRow[], isApp: boolean, all: ProcRow[]): string {
	if (where === "detached") return "unplug";
	if (where.startsWith("tmux")) return "columns-2";
	if (where === "macOS") return "apple";
	const bundle =
		rows.map((r) => bundleOf(r.exe)).find(Boolean) ??
		all.filter((r) => r.where === where && r.kind === "app").map((r) => bundleOf(r.exe)).find(Boolean) ??
		findApp(where.split(" · ")[0]);
	if (bundle) return `app:${bundle}`;
	return isApp ? "app-window" : "square-terminal";
}

/** How the Processes table is laid out: grouped under where-it-runs and folder headers, or one
 *  flat list where app, folder and branch are ordinary columns. */
export type View = "grouped" | "flat";
/** Columns sorted by the plugin (running sorts the others): App, Folder and Branch in the flat
 *  view, Ports in both. */
export const PLUGIN_SORT = ["where", "dir", "branch", "ports"] as const;
export type PluginSort = { key: (typeof PLUGIN_SORT)[number]; desc: boolean };
export const isPluginSort = (key: unknown): key is PluginSort["key"] => (PLUGIN_SORT as readonly unknown[]).includes(key);
/** Whether a plugin sort applies to a layout (the grouped layout has no App, Folder or Branch column). */
export const pluginSortFor = (view: View, sort: PluginSort | undefined): PluginSort | undefined => (sort && (view === "flat" || sort.key === "ports") ? sort : undefined);

/** Table column ↔ running's sort key. */
export const COLUMN_SORT: Record<string, SortKey> = { name: "name", cpu: "cpu", mem: "memory", uptime: "started" };
export const SORT_COLUMN: Record<SortKey, string> = { name: "name", cpu: "cpu", memory: "mem", started: "uptime" };

const KIND_RANK: Record<string, number> = { job: 0, term: 0, server: 1, daemon: 2, app: 3 };

type Val = number | string;
export type Options = {
	query: string;
	/** Show app and system servers (running hides them until `a`). */
	showAll: boolean;
	sort: SortKey;
	desc: boolean;
	/** Recent CPU % and memory KB per pid, oldest first, for sparklines. */
	history?: Map<number, { cpu: number[]; mem: number[] }>;
	now?: number;
	/** Checked filter values (none checked: everything). See `FILTERS`. */
	filters?: Partial<Record<FilterId, string[]>>;
	/** Whether an agent is waiting for the person (Claude Code's live status). */
	waiting?: (pid: number) => boolean;
	/** Grouped (default) or flat. */
	view?: View;
	/** Sorted by app, folder, branch (flat view) or port instead of running's sort. */
	pluginSort?: PluginSort;
	/** T3 Code's threads: open ones without an agent process are listed too. */
	t3?: T3Thread[];
};

// ── what a process is and how it's doing ─────────────────────────────────
/** Which agent a job is: running-core's harness, else recognized from its command line. */
export function agentOf(r: { displayArgv: string[]; exe?: string; agent?: Agent }): AgentKind | undefined {
	return (r.agent && agentById(r.agent.harness)) ?? detectAgent(r.displayArgv, r.exe);
}

/** How a process is doing. Agents: working / waiting for you / idle / new; anything: paused,
 *  zombie, waiting on disk, or just running. */
export type Activity = "working" | "waiting" | "idle" | "new" | "paused" | "zombie" | "disk" | "running";
export const ACTIVITY: Record<Activity, { label: string; color: Tone | Hue }> = {
	working: { label: "Working", color: "green" },
	waiting: { label: "Waiting for you", color: "red" },
	idle: { label: "Idle", color: "muted" },
	new: { label: "New", color: "info" },
	paused: { label: "Paused", color: "warning" },
	zombie: { label: "Zombie", color: "danger" },
	disk: { label: "Waiting on disk", color: "orange" },
	running: { label: "Running", color: "slate" },
};

/** Agents running-core doesn't know in depth count as working while they use the CPU. */
const BUSY_CPU = 3;

export function activity(r: { stat: string; cpu: number; pid: number; agent?: Agent }, isAgent: boolean, o: Pick<Options, "waiting"> = {}): Activity {
	const st = stateLabel(r.stat);
	if (st === "zombie") return "zombie";
	if (st === "paused") return "paused";
	if (st === "waiting on disk") return "disk";
	if (!isAgent) return "running";
	if (o.waiting?.(r.pid)) return "waiting";
	if (r.agent?.status) return r.agent.status === "working" ? "working" : r.agent.status === "new" ? "new" : "idle";
	return r.cpu >= BUSY_CPU ? "working" : "idle";
}

/** What its dot says: a web server, something else listening, an agent (busy / idle / waiting
 *  for you), a process in trouble (paused, zombie), or just a process. */
export type Service = "web" | "port" | "agent-busy" | "agent-idle" | "agent-waiting" | "paused" | "zombie" | "disk" | "agent-new" | "agent-stopped" | "plain";
export const SERVICE: Record<Service, { label: string; dot: Exclude<Dot, string> }> = {
	"agent-busy": { label: "Agent working", dot: { color: "green", pulse: true } },
	"agent-waiting": { label: "Agent waiting for you", dot: { color: "fuchsia", pulse: true } },
	"agent-idle": { label: "Agent idle", dot: { color: "green", dim: true } },
	web: { label: "Web server", dot: { color: "blue" } },
	port: { label: "Listening (not web)", dot: { color: "violet" } },
	paused: { label: "Paused", dot: { color: "amber" } },
    zombie: { label: "Zombie", dot: { color: "red" } },
    disk: { label: "Waiting on disk", dot: { color: "amber" } },
    "agent-new": { label: "Agent new session", dot: { color: "green", dim: true } },
	"agent-stopped": { label: "Agent not running (T3 Code)", dot: { color: "muted" } },
	plain: { label: "Other processes", dot: { color: "muted" } },
};

export function service(snap: Snapshot, r: { listen: Listen[] }, act: Activity, isAgent: boolean): Service {
	if (act === "paused" || act === "zombie" || act === "disk") return act;
	if (isAgent) return act === "working" ? "agent-busy" : act === "waiting" ? "agent-waiting" : act === "new" ? "agent-new" : "agent-idle";
	if (webUrl(snap, r)) return "web";
	return r.listen.length ? "port" : "plain";
}

/** The dot, with what it means in words (its tooltip). */
export function dotFor(snap: Snapshot, r: { listen: Listen[]; agent?: Agent }, act: Activity, svc: Service, agent: AgentKind | undefined, now?: number): Dot {
	const ports = r.listen.map((l) => `:${l.port}`).join(" ");
	const who = agent?.name ?? "Agent";
	const label =
		svc === "web" ? `Web server — ${webUrl(snap, r)}`
		: svc === "port" ? `Listening on ${ports} — not a web page`
		: svc === "agent-busy" ? `${who} is working${r.agent?.status ? "" : " (it's using the CPU)"}`
		: svc === "agent-waiting" ? `${who} is waiting for you`
		: svc === "agent-idle" ? (act === "new" ? `${who} — no conversation yet` : `${who} is ${r.agent ? agentState(r.agent, now) : "idle"}`)
		: svc === "agent-new" ? `${who} — no conversation yet`
        : ["paused", "zombie", "disk"].includes(svc) ? (act === "paused" ? "Paused (stopped with ⌃Z or SIGSTOP)" : act === "zombie" ? "Zombie — it exited, but its parent hasn't collected it" : "Waiting on the disk")
		: "Running";
	return { ...SERVICE[svc].dot, label };
}

// ── filters ──────────────────────────────────────────────────────────────
export type FilterId = "agent" | "service";
/** The filters, in toolbar order. Agent `none`: processes that aren't agents. */
export const FILTERS: { id: FilterId; label: string; icon: string }[] = [
	{ id: "agent", label: "Agent", icon: "bot" },
	{ id: "service", label: "State", icon: "circle-dot" },
];

/** A job's value for each filter. */
export function facetsOf(snap: Snapshot, r: ProcRow, o: Pick<Options, "waiting">): Record<FilterId, string> {
	const agent = agentOf(r);
	const act = activity(r, !!agent, o);
	return { agent: agent?.id ?? "none", service: service(snap, r, act, !!agent) };
}

const passes = (f: Record<FilterId, string>, filters: Options["filters"]) => (Object.keys(f) as FilterId[]).every((k) => !filters?.[k]?.length || filters[k]!.includes(f[k]));

/** How many jobs have each value, among those the other filters let through — so a count says
 *  what checking it would add. */
export function facetCounts(snap: Snapshot, o: Options): Record<FilterId, Map<string, number>> {
	const s = search(o.query);
	const out: Record<FilterId, Map<string, number>> = { agent: new Map(), service: new Map() };
	for (const r of snap.rows) {
		if (!(o.showAll || r.kind !== "app") || !s.test(searchable(snap, r))) continue;
		const f = facetsOf(snap, r, o);
		for (const k of Object.keys(out) as FilterId[]) {
			if (!passes(f, { ...o.filters, [k]: [] })) continue;
			out[k].set(f[k], (out[k].get(f[k]) ?? 0) + 1);
		}
	}
	const where = t3Section(snap);
	for (const t of stoppedThreads(snap, o)) {
		if (!s.test(threadSearchable(t, where))) continue;
		const f = threadFacets(t);
		for (const k of Object.keys(out) as FilterId[]) if (passes(f, { ...o.filters, [k]: [] })) out[k].set(f[k], (out[k].get(f[k]) ?? 0) + 1);
	}
	return out;
}

export type Built = {
	rows: Row[];
	search: Search;
	/** Jobs shown, of the jobs there are. */
	shown: number;
	total: number;
	/** App/system jobs left out (showAll off). */
	hiddenApps: number;
};

/** Whether a probe is worth opening: it speaks HTTP and isn't known to be something other than
 *  a page (an API). Unknown ones (HEAD refused, a redirect, no content type) still open. */
const opens = (p: Probe) => !!p.url && p.web !== false;
export function webUrl(snap: Snapshot, r: { listen: Listen[] }) {
	return snap.probes.find((p) => opens(p) && r.listen.some((l) => l.pid === p.pid && l.port === p.port))?.url;
}
/** A page's name. The probe is a HEAD (no page is loaded, so there's no title): `localhost:3000`. */
export const pageLabel = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

/** Everything a person might type to find a job. */
export function searchable(snap: Snapshot, r: ProcRow): (string | number | undefined)[] {
	const a = r.agent;
	const keptName = r.keptIndex !== undefined ? snap.kept.find((k) => k.index === r.keptIndex)?.name : undefined;
	return [
		displayName(r), r.command, r.argvCommand, r.cwd, tildify(r.cwd), r.pid, r.kind, sectionLabel(r.where), r.termLabel, r.cmux?.workspace, r.cmux?.surface, r.tty, r.exe, stateLabel(r.stat), keptName,
		...r.listen.flatMap((l) => [`:${l.port}`, l.host]),
		snap.branches[r.cwd] ?? undefined, webUrl(snap, r),
		a?.harness, a?.title, a?.model, a && agentState(a), a?.branch, a?.sessionId, r.t3?.title, r.t3?.project,
		...r.members.flatMap(memberSearchable),
	];
}
/**
 * The Ports column as plain text. Toolbelt draws object cells inside a size container and
 * shows their chips only when the cell is wide, so chips never appear in this narrow column.
 */
export const portsCell = (listen: Listen[]): string => {
	const ports = [...new Set(listen.map((l) => `:${l.port}`))];
	return ports.length > 2 ? `${ports.slice(0, 2).join(" ")} +${ports.length - 2}` : ports.join(" ");
};
const portsDetail = (section: string, listen: Listen[]) => (listen.length ? [{ section, label: "Ports", value: [...new Set(listen.map((l) => `${l.host}:${l.port}`))].join("  "), mono: true }] : []);

const memberSearchable = (m: Member) => [m.pid, m.argvCommand, tildify(m.cwd), ...m.listen.map((l) => `:${l.port}`)];

/** A job's dot. */
export function statusDot(snap: Snapshot, r: ProcRow, o: Pick<Options, "waiting" | "now"> = {}): Dot {
	const agent = agentOf(r);
	const act = activity(r, !!agent, o);
	return dotFor(snap, r, act, service(snap, r, act, !!agent), agent, o.now);
}

export function build(snap: Snapshot, o: Options): Built {
	const s = search(o.query);
	const sign = o.desc ? -1 : 1;
	const cmp = (a: Val, b: Val) => sign * (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true }));
	const jobVal = (j: ProcRow): Val => (o.sort === "started" ? j.etimeSec : o.sort === "memory" ? j.rssKb : o.sort === "cpu" ? j.cpu : displayName(j).toLowerCase());
	const memberVal = (m: Member): Val => (o.sort === "started" ? m.etimeSec : o.sort === "memory" ? m.rssKb : o.sort === "cpu" ? m.cpu : m.argvCommand.toLowerCase());
	const rankGroups = o.sort === "memory" || o.sort === "cpu";
	const groupVal = (js: ProcRow[], label: string): Val => (
        o.sort === "memory" ? js.reduce((largest, j) => Math.max(largest, j.rssKb), 0)
        : o.sort === "cpu" ? js.reduce((total, j) => total + j.cpu, 0) : label
    );
    // A job's RSS already includes its ordinary members. Nested jobs are disjoint
    // rows in running-core, so add those rows once, never their expanded members.
    const memorySummary = (jobs: ProcRow[]) => ({
        label: "Memory total (RSS)",
        column: "mem",
        value: `Σ ${mem(jobs.reduce((total, j) => total + j.rssKb, 0))}`,
        description: "Combined resident memory of the matching commands in this group, including their child processes. Shared memory may be counted by more than one process. Collapsing the group does not change this total.",
    });
	const byKey = (a: ProcRow, b: ProcRow) => cmp(jobVal(a), jobVal(b)) || a.pid - b.pid;
	const ps = pluginSortFor(o.view ?? "grouped", o.pluginSort);
	const order = (a: ProcRow, b: ProcRow) => (ps ? pluginCompare(snap, a, b, ps) : 0) || byKey(a, b);
	const portRank = (js: ProcRow[]) => portOf(js, !!ps?.desc);

	const all = snap.rows;
	const apps = all.filter((r) => r.kind === "app");
	const visible = all.filter((r) => (o.showAll || r.kind !== "app") && s.test(searchable(snap, r)) && passes(facetsOf(snap, r, o), o.filters));
	const summary = { search: s, shown: visible.length, total: all.length, hiddenApps: o.showAll ? 0 : apps.length };

	// Flat: every job is a row of its own (jobs started from a job stay nested under it), and
	// where it runs, its folder and branch are columns.
	if (o.view === "flat") {
		const pids = new Set(visible.map((j) => j.pid));
		const childJobsByParent = new Map<number, ProcRow[]>();
		for (const job of visible) if (job.parentRow !== undefined && pids.has(job.parentRow)) childJobsByParent.set(job.parentRow, [...(childJobsByParent.get(job.parentRow) ?? []), job]);
		const place = (j: ProcRow): Row => {
			const childJobs = [...(childJobsByParent.get(j.pid) ?? [])].sort(order);
			const members = sortTree(j.members, memberVal, cmp).map((m) => memberRow(snap, j, m, o));
			const memberHit = !s.empty && j.members.some((m) => s.test(memberSearchable(m)));
			const children = [...nestMembers(j, members), ...childJobs.map(place)];
			return { ...jobRow(snap, j, o, childJobs), children: children.length ? children : undefined, open: childJobs.length > 0 || memberHit || undefined };
		};
		const roots = visible.filter((j) => j.parentRow === undefined || !pids.has(j.parentRow)).sort(order);
		return { rows: withThreads(snap, capNesting(roots.map(place)), o, s), ...summary };
	}

	// Sections: by where, terminals before servers before apps, then by name (or the largest command for memory sorting).
	const sections = new Map<string, ProcRow[]>();
	for (const j of visible) { const where = j.where.startsWith("tmux") ? "tmux" : j.where; sections.set(where, [...(sections.get(where) ?? []), j]); }
	const rank = (js: ProcRow[]) => Math.min(...js.map((j) => KIND_RANK[j.kind] ?? 9));
	let ordered = [...sections.entries()].sort((a, b) => rank(a[1]) - rank(b[1]) || sectionLabel(a[0]).localeCompare(sectionLabel(b[0])));
	if (ps?.key === "ports") ordered = ordered.sort((a, b) => comparePorts(portRank(a[1]), portRank(b[1]), ps.desc));
	else if (rankGroups) ordered = ordered.sort((a, b) => cmp(groupVal(a[1], a[0]), groupVal(b[1], b[0])));

	const rows: Row[] = [];
	for (const [where, js] of ordered) {
		const isApp = js.every((j) => j.kind === "app");
		const section = {
			id: `w:${where}`,
			label: where === "tmux" ? "TMUX" : sectionLabel(where),
			tag: where === "detached" ? "no terminal" : isApp ? "app" : undefined,
			muted: isApp,
			icon: sectionIcon(where, js, isApp, all),
            summary: memorySummary(js),
		};
		const pids = new Set(js.map((j) => j.pid));
		const roots = js.filter((j) => j.parentRow === undefined || !pids.has(j.parentRow));
        const childJobsByParent = new Map<number, ProcRow[]>();
        for (const job of js) if (job.parentRow !== undefined) childJobsByParent.set(job.parentRow, [...(childJobsByParent.get(job.parentRow) ?? []), job]);
        const jobsUnder = (roots: ProcRow[]) => {
            const jobs: ProcRow[] = [], seen = new Set<number>(), pending = [...roots];
            while (pending.length) {
                const job = pending.pop()!;
                if (seen.has(job.pid)) continue;
                seen.add(job.pid); jobs.push(job);
                pending.push(...(childJobsByParent.get(job.pid) ?? []));
            }
            return jobs;
        };
		const dirs = new Map<string, ProcRow[]>();
		for (const j of roots) dirs.set(j.cwd, [...(dirs.get(j.cwd) ?? []), j]);
		const directoryJobs = new Map([...dirs.entries()].map(([dir, roots]) => [dir, jobsUnder(roots)]));
        const dirRank = ([dir, roots]: [string, ProcRow[]]) => groupVal(o.sort === "memory" ? directoryJobs.get(dir)! : roots, dir);
        const byDirName = (a: [string, ProcRow[]], b: [string, ProcRow[]]) => tildify(a[0]).localeCompare(tildify(b[0]), undefined, { numeric: true });
        const dirList = [...dirs.entries()].sort((a, b) =>
            ps?.key === "ports" ? comparePorts(portRank(directoryJobs.get(a[0])!), portRank(directoryJobs.get(b[0])!), ps.desc) || byDirName(a, b)
            : rankGroups ? cmp(dirRank(a), dirRank(b)) : byDirName(a, b));
		for (const [dir, djs] of dirList) {
			const branch = dir && dir !== "/" ? (snap.branches[dir] ?? undefined) : undefined;
			const group = [section, { id: `d:${where}:${dir}`, label: tildify(dir) || "—", strong: dir && dir !== "/" ? projectPart(tildify(dir)) : undefined, sub: branch ?? undefined, summary: memorySummary(directoryJobs.get(dir)!) }];
			const place = (j: ProcRow): Row => {
				const childJobs = [...(childJobsByParent.get(j.pid) ?? [])].sort(order);
				const members = sortTree(j.members, memberVal, cmp).map((m) => memberRow(snap, j, m, o));
				// Expanded when jobs were started from it, or the search matched one of its processes.
				const memberHit = !s.empty && j.members.some((m) => s.test(memberSearchable(m)));
				const children = [...nestMembers(j, members), ...childJobs.map(place)];
				return { ...jobRow(snap, j, o, childJobs), children: children.length ? children : undefined, open: childJobs.length > 0 || memberHit || undefined };
			};
			for (const j of djs.sort(order)) rows.push({ ...place(j), group });
		}
	}
	return { rows: withThreads(snap, capNesting(rows), o, s), ...summary };
}

/** How many levels of rows a job keeps (the job itself is level 1). Toolbelt refuses a tree
 *  nested deeper than its protocol limit, and a test runner a dozen shells down gets there:
 *  anything below the last level is listed, in order, under its ancestor at that level. */
export const MAX_NESTING = 8;
export function capNesting(rows: Row[], level = 1): Row[] {
	return rows.map((r) => {
		if (!r.children) return r;
		if (level < MAX_NESTING) return { ...r, children: capNesting(r.children, level + 1) };
		const flat: Row[] = [];
		const walk = (list: Row[]) => {
			for (const c of list) {
				flat.push({ ...c, children: undefined });
				if (c.children) walk(c.children);
			}
		};
		walk(r.children);
		return { ...r, children: flat };
	});
}

/** JSON values in `v` as Toolbelt counts them for its protocol limit: every object, array,
 *  string, number and boolean (keys aren't counted). */
export function countValues(v: unknown): number {
	let n = 1;
	if (v && typeof v === "object") for (const c of Object.values(v)) if (c !== undefined) n += countValues(c);
	return n;
}

type Trim = (r: Row, nested: boolean) => Row;
const noSpark = (c: Cell | undefined) => (c && typeof c === "object" && "spark" in c ? { ...c, spark: undefined } : c);
const withoutSparks: Trim = (r) => (r.cells ? { ...r, cells: { ...r.cells, cpu: noSpark(r.cells.cpu)!, mem: noSpark(r.cells.mem)! } } : r);
const only = (nestedOnly: boolean, t: Trim): Trim => (r, nested) => (nested || !nestedOnly ? t(r, nested) : r);
/** What to leave out, in order, when a list gets too big to send: detail that a row already
 *  shows elsewhere, or that is only seen after selecting a nested row. */
const TRIMS: Trim[] = [
	only(true, withoutSparks),
	withoutSparks,
	only(true, (r) => ({ ...r, details: undefined, stats: undefined })),
	(r) => ({ ...r, details: undefined }),
];
const trimRows = (rows: Row[], t: Trim, nested = false): Row[] => rows.map((r) => {
	const out = t(r, nested);
	return out.children ? { ...out, children: trimRows(out.children, t, true) } : out;
});

/**
 * Keeps the table rows within `budget` JSON values, since Toolbelt rejects (and reports as a
 * crash) a message with more values than its protocol allows. Leaves out sparklines, then
 * nested rows' details, then all details; as a last resort, drops rows from the end.
 */
export function fitRows(rows: Row[], budget: number): { rows: Row[]; trimmed: boolean; dropped: number } {
	let size = countValues(rows);
	if (size <= budget) return { rows, trimmed: false, dropped: 0 };
	for (const t of TRIMS) {
		rows = trimRows(rows, t);
		size = countValues(rows);
		if (size <= budget) return { rows, trimmed: true, dropped: 0 };
	}
	const kept: Row[] = [];
	let used = 1;
	for (const r of rows) {
		const n = countValues(r);
		if (used + n > budget) break;
		kept.push(r);
		used += n;
	}
	return { rows: kept, trimmed: true, dropped: rows.length - kept.length };
}

/** Rows ordered by a plugin sort; rows without a value (no branch, no port) go last either way. */
function pluginCompare(snap: Snapshot, a: ProcRow, b: ProcRow, ps: PluginSort): number {
	if (ps.key === "ports") return comparePorts(portOf([a], ps.desc), portOf([b], ps.desc), ps.desc);
	const x = flatText(snap, a, ps.key), y = flatText(snap, b, ps.key);
	if (!x !== !y) return x ? -1 : 1;
	return (ps.desc ? -1 : 1) * x.localeCompare(y, undefined, { numeric: true });
}

/** The port jobs sort by: their lowest port ascending, their highest descending (so the
 *  biggest port leads a descending list). */
function portOf(jobs: ProcRow[], desc: boolean): number | undefined {
	const ports = jobs.flatMap((j) => j.listen.map((l) => l.port));
	return ports.length ? (desc ? Math.max(...ports) : Math.min(...ports)) : undefined;
}
function comparePorts(x: number | undefined, y: number | undefined, desc: boolean): number {
	if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? 1 : -1;
	return (desc ? -1 : 1) * (x - y);
}

/** A job's app, folder or branch, as the flat view shows and sorts it. */
function flatText(snap: Snapshot, r: ProcRow, key: Exclude<PluginSort["key"], "ports">): string {
	if (key === "where") return sectionLabel(r.where);
	if (key === "dir") return tildify(r.cwd);
	return (r.cwd && r.cwd !== "/" ? snap.branches[r.cwd] : undefined) ?? "";
}

/** A folder led by its project ("toolbelt/t3-…"), its location underneath ("~/worktrees"), so a
 *  narrow column cuts the location, not the project. */
function folderCell(dir: string): Cell {
	const project = dir && dir !== "/" ? projectPart(dir) : undefined;
	const at = project ? dir.lastIndexOf(`/${project}`) : -1;
	if (!project || at < 0) return { text: dir || "—", mono: true };
	return { text: dir.slice(at + 1), strong: project, sub: dir.slice(0, at) || "/", mono: true };
}

/** The flat view's App, Folder and Branch cells. */
function placeCells(snap: Snapshot, r: ProcRow): Row["cells"] {
	const dir = tildify(r.cwd);
	const branch = flatText(snap, r, "branch");
	const isApp = r.kind === "app";
	return {
		where: { text: sectionLabel(r.where), icon: sectionIcon(r.where.startsWith("tmux") ? "tmux" : r.where, [r], isApp, snap.rows), tone: isApp ? "muted" : undefined },
		dir: folderCell(dir),
		...(branch ? { branch: { text: branch, icon: "git-branch", mono: true } } : {}),
	};
}

/** Siblings follow the sort; parents stay above their children. Flat, parent first. */
export function sortTree(members: Member[], value: (m: Member) => Val, cmp: (a: Val, b: Val) => number): Member[] {
	const pids = new Set(members.map((m) => m.pid));
	const kids = new Map<number, Member[]>();
	const tops: Member[] = [];
	for (const m of members) (pids.has(m.ppid) ? kids.set(m.ppid, [...(kids.get(m.ppid) ?? []), m]) : tops.push(m));
	const out: Member[] = [];
	const walk = (list: Member[]) => {
		for (const m of list.sort((a, b) => cmp(value(a), value(b)) || a.pid - b.pid)) {
			out.push(m);
			walk(kids.get(m.pid) ?? []);
		}
	};
	walk(tops);
	return out;
}

/** Member rows (flat, sorted) into a tree by parent pid. */
function nestMembers(job: ProcRow, flat: Row[]): Row[] {
	const byPid = new Map(job.members.map((m) => [String(m.pid), m]));
	const rows = new Map(flat.map((r) => [r.id, { ...r, children: [] as Row[] }]));
	const tops: Row[] = [];
	for (const r of flat) {
		const m = byPid.get(r.id)!;
		const parent = rows.get(String(m.ppid));
		(parent ? parent.children : tops).push(rows.get(r.id)!);
	}
	const clean = (r: Row & { children: Row[] }): Row => ({ ...r, children: r.children.length ? r.children.map((c) => clean(c as Row & { children: Row[] })) : undefined });
	return tops.map((r) => clean(r as Row & { children: Row[] }));
}

/** Points per sparkline: the latest samples only, so long-running lists stay small. */
export const SPARK_POINTS = 16;
const spark = (o: Options, pid: number, key: "cpu" | "mem") => {
	const h = o.history?.get(pid)?.[key];
	return h && h.length > 1 ? h.slice(-SPARK_POINTS) : undefined;
};

/** The pills on a job's second line: which agent, and how it (or any process) is doing. */
function tagsFor(r: ProcRow, agent: AgentKind | undefined, act: Activity, o: Options): Tag[] {
	const tags: Tag[] = [];
	if (agent) tags.push({ text: agent.name, color: agent.hue, icon: asset(`agent-${agent.id}`) });
	if (act !== "running") {
		const text = act === "idle" && r.agent ? agentState(r.agent, o.now) : ACTIVITY[act].label.toLowerCase();
		tags.push({ text, color: ACTIVITY[act].color });
	}
	return tags;
}

/** Where an action could go, for a job with processes of its own: the job, the processes it
 *  started (and jobs started from it). Only listed when there's more than one. */
function targetsFor(snap: Snapshot, r: ProcRow, childJobs: ProcRow[]): Row["targets"] {
	const procs: { pid: number; label: string; cwd: string; listen: Listen[]; tty?: string }[] = [
		{ pid: r.pid, label: displayName(r), cwd: r.cwd, listen: r.listen.filter((l) => l.pid === r.pid), tty: r.tty },
		...r.members.map((m) => ({ pid: m.pid, label: m.argvCommand, cwd: m.cwd, listen: m.listen })),
		...childJobs.map((c) => ({ pid: c.pid, label: displayName(c), cwd: c.cwd, listen: c.listen, tty: c.tty })),
	];
	const sub = (p: (typeof procs)[number]) => [`pid ${p.pid}`, ...p.listen.map((l) => `:${l.port}`)].join(" · ");
	const peek: Target[] = procs.map((p) => ({ id: String(p.pid), label: p.label, sub: sub(p), icon: p.pid === r.pid ? "square-terminal" : "corner-down-right" }));
	// Its own terminal, and the terminals of jobs started from it.
	const jump: Target[] = [r, ...childJobs].filter((j) => j.tty).map((j) => ({ id: String(j.pid), label: displayName(j), sub: `${j.termLabel || j.tty} · pid ${j.pid}`, icon: "square-terminal" }));
	const open: Target[] = snap.probes
		.filter((p) => opens(p) && [...r.listen, ...childJobs.flatMap((c) => c.listen)].some((l) => l.pid === p.pid && l.port === p.port))
		.map((p) => ({ id: p.url!, label: pageLabel(p.url!), sub: `pid ${p.pid}`, icon: "globe" }));
	return { output: peek, focus: jump, open };
}

/**
 * "Started processes": a job's processes and the jobs started from it, those with ports first
 * (web pages apart from other listeners), each with Peek and — for web pages — Open.
 */
function startedSection(snap: Snapshot, r: ProcRow, childJobs: ProcRow[]): DetailItem[] {
	const S = "Started processes";
	const all = [...r.members.map((m) => ({ pid: m.pid, command: m.argvCommand, listen: m.listen, stat: m.stat })), ...childJobs.map((c) => ({ pid: c.pid, command: displayName(c), listen: c.listen, stat: c.stat }))];
	if (!all.length) return [];
	const kind = (p: (typeof all)[number]) => (webUrl(snap, p) ? 0 : p.listen.length ? 1 : 2);
	const sorted = [...all].sort((a, b) => kind(a) - kind(b) || a.pid - b.pid);
	const LIMIT = 12;
	const items: DetailItem[] = sorted.slice(0, LIMIT).map((p) => {
		const url = webUrl(snap, p);
		const ports = p.listen.map((l) => `:${l.port}`).join(" ");
		const st = stateLabel(p.stat);
		return {
			section: S,
			label: [url ? `web ${ports}` : ports ? `port ${ports}` : "", `pid ${p.pid}`, st].filter(Boolean).join(" · "),
			value: p.command,
			mono: true,
			dot: url ? { color: "blue", label: url } : ports ? { color: "violet", label: `Listening on ${ports} — not a web page` } : st ? "amber" : "muted",
			actionRow: String(p.pid),
			actions: [{ id: "output", label: "Peek", icon: "scan-eye" }, ...(url ? [{ id: "open", label: `Open ${url}`, icon: "globe" }] : [])],
		};
	});
	const web = all.filter((p) => webUrl(snap, p)).length, ports = all.filter((p) => p.listen.length && !webUrl(snap, p)).length;
	const summary = [`${all.length} in all`, web ? `${web} web` : "", ports ? `${ports} listening` : ""].filter(Boolean).join(" · ");
	return [{ section: S, label: "Summary", value: summary }, ...items, ...(all.length > LIMIT ? [{ section: S, label: "More", value: `and ${all.length - LIMIT} more — expand the row to see them all` }] : [])];
}

function jobRow(snap: Snapshot, r: ProcRow, o: Options, childJobs: ProcRow[] = []): Row {
	const a = r.agent;
	const agent = agentOf(r);
	const act = activity(r, !!agent, o);
	const svc = service(snap, r, act, !!agent);
	const url = webUrl(snap, r);
	const kept = r.keptIndex !== undefined ? snap.kept.find((k) => k.index === r.keptIndex) : undefined;
	const sub = [
		r.cmux ? `CMUX · ${r.cmux.workspace} / ${r.cmux.surface}` : r.where.startsWith("tmux ") ? r.where.slice(5) : "",
		agent ? "" : r.kind,
		r.leaderGone ? `launcher exited · ${r.pidCount} left running` : r.pidCount > 1 ? `${r.pidCount} processes` : "",
		r.source === "history" ? "command guessed from history" : "",
	].filter(Boolean).join(" · ");
	const branch = snap.branches[r.cwd];
	const bundle = r.kind === "app" ? bundleOf(r.exe) : undefined;
	const P = "Process", C = "Command", N = "Network", A = "Agent";
	return {
		id: String(r.pid),
		cells: {
			name: {
				text: (r.leaderGone ? "⤷ " : "") + displayName(r),
				sub,
				tags: tagsFor(r, agent, act, o),
				marks: kept ? [{ icon: "bookmark", tooltip: `A running instance of the kept command “${kept.name ?? kept.command}”`, color: "amber" }] : undefined,
				...(bundle ? { icon: `app:${bundle}` } : { dot: dotFor(snap, r, act, svc, agent, o.now) }),
				mono: !a && !bundle,
			},
			ports: portsCell(r.listen),
			cpu: { text: `${r.cpu.toFixed(1)}%`, spark: spark(o, r.pid, "cpu"), mono: true, tone: cpuTone(r.cpu) },
			mem: { text: mem(r.rssKb), spark: spark(o, r.pid, "mem"), mono: true, tone: memTone(r.rssKb) },
			uptime: dur(r.etimeSec),
			...(o.view === "flat" ? placeCells(snap, r) : {}),
		},
		actions: ["focus", "output", ...(url || childJobs.some((c) => webUrl(snap, c)) ? ["open"] : []), ...(stateLabel(r.stat) ? ["why"] : []), kept ? "edit-kept" : "keep", "copy", "restart", "stop", "kill"],
		targets: targetsFor(snap, r, childJobs),
		stats: [
			{ label: "CPU", value: `${r.cpu.toFixed(1)}%`, tone: cpuTone(r.cpu) },
			{ label: "Memory", value: mem(r.rssKb), tone: memTone(r.rssKb) },
			{ label: "Up", value: dur(r.etimeSec) },
		],
		details: [
			...(r.t3 ? threadDetails({ title: r.t3.title, project: r.t3.project }) : []),
			{ section: C, label: "Command", value: r.command, mono: true },
			...(r.command !== r.argvCommand ? [{ section: C, label: "Running as", value: r.argvCommand, mono: true }] : []),
			{ section: C, label: "Directory", value: tildify(r.cwd), mono: true },
			...(branch ? [{ section: C, label: "Git branch", value: branch, mono: true }] : []),
			...(kept ? [{ section: C, label: "Kept as", value: kept.name ?? kept.command }] : []),
			...(url ? [{ section: N, label: "URL", value: url, mono: true }] : []),
			...portsDetail(N, r.listen),
			...(a
				? [
						{ section: A, label: "Agent", value: [a.harness, a.model].filter(Boolean).join(" · ") },
						{ section: A, label: "Status", value: agentState(a, o.now) },
						...(a.tokens ? [{ section: A, label: "Tokens", value: a.tokens.toLocaleString() + (a.costUsd ? ` · $${a.costUsd.toFixed(2)}` : "") }] : []),
						...(a.branch ? [{ section: A, label: "Agent branch", value: a.branch, mono: true }] : []),
						...(a.resume ? [{ section: A, label: "Resume with", value: a.resume, mono: true }] : []),
					]
				: agent
					? [
							{ section: A, label: "Agent", value: agent.name },
							{ section: A, label: "Status", value: `${ACTIVITY[act].label}${act === "working" || act === "idle" ? " (from its CPU use)" : ""}` },
						]
					: []),
			...(r.cmux ? [{ section: P, label: "CMUX workspace", value: r.cmux.workspace }, { section: P, label: "CMUX surface", value: r.cmux.surface }] : []),
            { section: P, label: "Where", value: [sectionLabel(r.where), r.termLabel && r.termLabel !== r.where ? r.termLabel : ""].filter(Boolean).join(" · ") },
			{ section: P, label: "PID", value: `${r.pid}${r.pgid ? ` · group ${r.pgid}` : ""}`, mono: true, copy: false },
			...(r.tty ? [{ section: P, label: "TTY", value: r.tty, mono: true, copy: false }] : []),
			...(stateLabel(r.stat) ? [{ section: P, label: "State", value: stateLabel(r.stat), tone: "warning" as const }] : []),
			...(r.leaderGone ? [{ section: P, label: "Launcher", value: "exited — these processes were left running", tone: "warning" as const }] : []),
			...(bundle ? [{ section: P, label: "App", value: tildify(bundle), mono: true }] : []),
			...startedSection(snap, r, childJobs),
		],
	};
}

function memberRow(snap: Snapshot, job: ProcRow, m: Member, o: Options): Row {
	const url = webUrl(snap, m);
	const agent = agentOf(m);
	const act = activity(m, !!agent, o);
	const svc = service(snap, m, act, !!agent);
	return {
		id: String(m.pid),
		cells: {
			name: {
				text: m.argvCommand,
				sub: [`pid ${m.pid}`, m.pidCount > 1 ? `${m.pidCount} processes` : ""].filter(Boolean).join(" · "),
				tags: [...(agent ? [{ text: agent.name, color: agent.hue, icon: "bot" }] : []), ...(act !== "running" ? [{ text: ACTIVITY[act].label.toLowerCase(), color: ACTIVITY[act].color }] : [])],
				dot: dotFor(snap, m, act, svc, agent, o.now),
				mono: true,
			},
			ports: portsCell(m.listen),
			cpu: { text: `${m.cpu.toFixed(1)}%`, spark: spark(o, m.pid, "cpu"), mono: true, tone: cpuTone(m.cpu) },
			mem: { text: mem(m.rssKb), spark: spark(o, m.pid, "mem"), mono: true, tone: memTone(m.rssKb) },
			uptime: dur(m.etimeSec),
			// Processes inside a job show a folder only when it isn't the job's.
			...(o.view === "flat" && m.cwd && m.cwd !== job.cwd ? { dir: { text: tildify(m.cwd), mono: true } } : {}),
		},
		actions: ["output", ...(url ? ["open"] : []), ...(stateLabel(m.stat) ? ["why"] : []), "copy", "stop", "kill"],
		stats: [
			{ label: "CPU", value: `${m.cpu.toFixed(1)}%`, tone: cpuTone(m.cpu) },
			{ label: "Memory", value: mem(m.rssKb), tone: memTone(m.rssKb) },
			{ label: "Up", value: dur(m.etimeSec) },
		],
		details: [
			{ section: "Command", label: "Command", value: m.argvCommand, mono: true },
			{ section: "Command", label: "Directory", value: tildify(m.cwd), mono: true },
			...(url ? [{ section: "Network", label: "URL", value: url, mono: true }] : []),
			...portsDetail("Network", m.listen),
			{ section: "Process", label: "Part of", value: displayName(job) },
			{ section: "Process", label: "PID · parent", value: `${m.pid} · ${m.ppid}`, mono: true, copy: false },
			...(stateLabel(m.stat) ? [{ section: "Process", label: "State", value: stateLabel(m.stat), tone: "warning" as const }] : []),
		],
	};
}

/** The job a pid belongs to, and the member if it isn't the job itself. */
// ── T3 Code threads without a process ────────────────────────────────────
/** Open T3 Code threads that have no agent process (T3 Code starts one when you send the
 *  thread a message). Ids are `t3:<thread>`, never a pid. */
export function stoppedThreads(snap: Snapshot, o: Pick<Options, "t3">): T3Thread[] {
	const live = new Set(snap.rows.map((r) => r.t3?.id).filter(Boolean));
	return (o.t3 ?? []).filter((t) => t.open && !live.has(t.id)).sort((a, b) => b.lastActive - a.lastActive);
}
export const THREAD_ROW = "t3:";
export const threadOfRow = (o: Pick<Options, "t3">, rowId: unknown) => (typeof rowId === "string" && rowId.startsWith(THREAD_ROW) ? o.t3?.find((t) => t.id === rowId.slice(THREAD_ROW.length)) : undefined);

/** The section T3 Code's agents are in: as running names it (“T3 Code (Beta)”), else “T3 Code”. */
const t3Section = (snap: Snapshot) => snap.rows.find((r) => isT3(r.where))?.where ?? "T3 Code";
const threadFacets = (t: T3Thread): Record<FilterId, string> => ({ agent: agentById(t.harness) ? t.harness : "none", service: threadService(t) });
const threadService = (t: T3Thread): Service => (t.state === "waiting" ? "agent-waiting" : t.state === "working" ? "agent-busy" : "agent-stopped");
const threadSearchable = (t: T3Thread, where: string) => [t.title, t.project, t.cwd, t.cwd && tildify(t.cwd), t.branch, where, "T3 Code", t.harness, agentById(t.harness)?.name, "not running", t.session];
const threadDetails = (t: Pick<T3Thread, "title" | "project">) => [
	{ section: "T3 Code", label: "Thread", value: t.title },
	...(t.project ? [{ section: "T3 Code", label: "Project", value: t.project }] : []),
];

function threadRow(t: T3Thread, o: Options, where: string): Row {
	const agent = agentById(t.harness);
	const now = o.now ?? Date.now();
	const ago = dur(Math.max(0, (now - t.lastActive) / 1000));
	const snoozed = t.snoozedUntil ? new Date(t.snoozedUntil).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }) : undefined;
	const svc = threadService(t);
	const who = agent?.name ?? "The agent";
	const label = t.state === "waiting" ? `T3 Code is waiting for your answer — ${who} isn't running` : t.state === "working" ? `T3 Code says ${who} is working, but no process was found` : `Not running — T3 Code starts ${who} when you send this thread a message`;
	const dir = t.cwd ? tildify(t.cwd) : "";
	const S = "T3 Code";
	return {
		id: THREAD_ROW + t.id,
		cells: {
			name: {
				text: t.title,
				sub: [t.project, snoozed ? `snoozed until ${snoozed}` : `last active ${ago} ago`].filter(Boolean).join(" · "),
				tags: [...(agent ? [{ text: agent.name, color: agent.hue, icon: asset(`agent-${agent.id}`) }] : []), { text: t.state === "idle" ? "not running" : t.state === "waiting" ? "waiting for you" : "working", color: t.state === "idle" ? ("muted" as const) : ACTIVITY[t.state].color }],
				dot: { ...SERVICE[svc].dot, label },
				mono: false,
			},
			ports: "",
			cpu: "",
			mem: "",
			uptime: "",
			...(o.view === "flat" ? { where: { text: sectionLabel(where), icon: sectionIcon(where, [], true, []) }, dir: folderCell(dir), ...(t.branch ? { branch: { text: t.branch, icon: "git-branch", mono: true } } : {}) } : {}),
		},
		actions: ["t3-open", ...(t.harness === "claude" && t.session ? ["output"] : [])],
		details: [
			...threadDetails(t),
			{ section: S, label: "State", value: t.state === "idle" ? "Not running" : t.state === "waiting" ? "Waiting for you" : "Working" },
			{ section: S, label: "Last active", value: new Date(t.lastActive).toLocaleString() },
			...(snoozed ? [{ section: S, label: "Snoozed until", value: new Date(t.snoozedUntil!).toLocaleString() }] : []),
			...(dir ? [{ section: S, label: "Folder", value: dir, mono: true }] : []),
			...(t.branch ? [{ section: S, label: "Git branch", value: t.branch, mono: true }] : []),
			...(t.session ? [{ section: S, label: `${who} session`, value: t.session, mono: true }] : []),
		],
	};
}

/** The table's rows with T3 Code's process-less threads added: in the grouped layout under
 *  T3 Code's section and their folder (after its running jobs), in the flat layout at the end. */
function withThreads(snap: Snapshot, rows: Row[], o: Options, s: Search): Row[] {
	const where = t3Section(snap);
	const threads = stoppedThreads(snap, o).filter((t) => s.test(threadSearchable(t, where)) && passes(threadFacets(t), o.filters));
	if (!threads.length) return rows;
	const out = [...rows];
	for (const t of threads) {
		const row = threadRow(t, o, where);
		if (o.view === "flat") {
			out.push(row);
			continue;
		}
		const secId = `w:${where}`, dir = t.cwd ?? "", dirId = `d:${where}:${dir}`;
		const groupOf = (r: Row) => (Array.isArray(r.group) ? (r.group as { id?: string }[]) : []);
		const lastIn = (id: string, level: number) => {
			for (let i = out.length - 1; i >= 0; i--) if (groupOf(out[i]!)[level]?.id === id) return i;
			return -1;
		};
		const section = (out[lastIn(secId, 0)]?.group as object[] | undefined)?.[0] ?? { id: secId, label: sectionLabel(where), icon: sectionIcon(where, [], true, []) };
		const folder = (out[lastIn(dirId, 1)]?.group as object[] | undefined)?.[1] ?? { id: dirId, label: tildify(dir) || "—", strong: dir && dir !== "/" ? projectPart(tildify(dir)) : undefined, sub: (dir && snap.branches[dir]) || t.branch };
		const at = lastIn(dirId, 1) >= 0 ? lastIn(dirId, 1) + 1 : lastIn(secId, 0) >= 0 ? lastIn(secId, 0) + 1 : out.length;
		out.splice(at, 0, { ...row, group: [section, folder] as Row["group"] });
	}
	return out;
}

// ── lines ────────────────────────────────────────────────────────────────
const epochMs = (t: number | undefined) => (t ? (t > 1e12 ? t : t * 1000) : undefined);
const whereFacts = (cwd: string | undefined, branch: string | null | undefined) => [
	...(cwd ? [{ label: "Folder", value: tildify(cwd) }] : []),
	...(branch ? [{ label: "Branch", value: branch }] : []),
];

/**
 * What Processes has for the person right now (`ctx.lines`): one line per coding-agent session
 * that waits for them, and nothing for any other process. A live agent's line has its row's id
 * (the pid) and the row's Jump; a T3 Code thread that waits with no agent process has its
 * `t3:<thread>` row's id and Open T3 Code (a snoozed one was put off on purpose, so it has no
 * line). Both buttons bring another app forward, so they are `leaves`. Longest wait first.
 */
export function waitingLines(snap: Snapshot, o: Pick<Options, "waiting" | "t3">): Line[] {
	const lines: Line[] = [];
	for (const r of snap.rows) {
		const agent = agentOf(r);
		if (!agent || activity(r, true, o) !== "waiting") continue;
		const inT3 = isT3(r.where) && !r.tty;
		const facts = whereFacts(r.cwd && r.cwd !== "/" ? r.cwd : undefined, snap.branches[r.cwd] ?? r.agent?.branch);
		const at = epochMs(r.agent?.lastActive);
		lines.push({
			id: String(r.pid),
			title: r.agent?.title || (r.cwd && r.cwd !== "/" ? projectPart(tildify(r.cwd)) : undefined) || displayName(r),
			reason: `${agent.name} is waiting for you`,
			urgency: "waiting",
			...(at ? { at } : {}),
			...(r.t3 ? { tag: "T3 Code" } : {}),
			...(facts.length ? { detail: { facts } } : {}),
			actions: [{ id: "focus", label: inT3 ? "Open T3 Code" : "Jump to terminal", leaves: true }],
		});
	}
	for (const t of stoppedThreads(snap, o)) {
		if (t.state !== "waiting" || t.snoozedUntil) continue;
		const facts = whereFacts(t.cwd, (t.cwd && snap.branches[t.cwd]) || t.branch);
		lines.push({
			id: THREAD_ROW + t.id,
			title: t.title,
			reason: "T3 Code is waiting for your answer",
			urgency: "waiting",
			...(t.lastActive ? { at: t.lastActive } : {}),
			tag: "T3 Code",
			...(facts.length ? { detail: { facts } } : {}),
			actions: [{ id: "t3-open", label: "Open T3 Code", leaves: true }],
		});
	}
	return lines.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity)).slice(0, LINE_LIMITS.lines);
}

export function locate(snap: Snapshot | null, pid: number): { row: ProcRow; member?: Member } | undefined {
	for (const row of snap?.rows ?? []) {
		if (row.pid === pid) return { row };
		const member = row.members.find((m) => m.pid === pid);
		if (member) return { row, member };
	}
}

/** Strip terminal escape codes (colors, cursor moves) from output lines. */
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g, "");

/** A peek source's name: the terminal, an agent's conversation, or a log file. */
export const sourceLabel = (s: string | undefined) => (s === undefined ? "Terminal" : s === "@transcript" ? "Conversation" : (s.split("/").pop() ?? s));
