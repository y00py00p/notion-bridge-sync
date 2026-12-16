// End-to-end tests: the real SyncEngine + NotionApi against a realistic
// HTTP-level fake of the Notion API (test/notion-http-fake.ts).

import assert from "node:assert/strict";
import { NotionServer, ServerOptions, undash } from "./notion-http-fake";
import { NotionApi } from "../src/notion/api";
import { FakeVault, MemStorage, TestUI } from "./fakes";
import { EngineSettings, SyncEngine, SyncResult, splitFrontmatter, TargetChoice, RegionChoice, ConflictRegion } from "../src/sync/engine";
import { SyncState } from "../src/sync/state";
import { LinkStore } from "../src/sync/links";

/** FakeVault that behaves like Obsidian: renames and deletions fire the link-store events. */
class ObsVault extends FakeVault {
	links?: LinkStore;
	async rename(a: string, b: string) {
		await super.rename(a, b);
		this.links?.renamed(a, b);
	}
	remove(p: string) {
		for (const k of [...this.files.keys()]) if (k === p || k.startsWith(`${p}/`)) this.files.delete(k);
		this.links?.deleted(p);
	}
	moveFolder(a: string, b: string) {
		for (const k of [...this.files.keys()]) if (k.startsWith(`${a}/`)) {
			this.files.set(b + k.slice(a.length), this.files.get(k)!);
			this.files.delete(k);
		}
		this.links?.renamed(a, b);
	}
	touch(p: string, t: number) {
		this.times.set(p, { ctime: t, mtime: t });
	}
}

class UI extends TestUI {
	regionAnswer: RegionChoice[] | null | undefined;
	regions: ConflictRegion[][] = [];
	target: TargetChoice | null = null;
	targetsAsked = 0;
	async resolveRegions(_p: string, r: ConflictRegion[]) {
		this.regions.push(r);
		return this.regionAnswer === undefined ? r.map(() => "both" as RegionChoice) : this.regionAnswer;
	}
	chooseTarget = async () => {
		this.targetsAsked++;
		return this.target ?? ({ kind: "auto" } as TargetChoice);
	};
}

const BASE: EngineSettings = {
	idKey: "notion-id", urlKey: "notion-url", rootMode: "page", rootPageId: "", fallbackParentId: "", pullFolder: "",
	excludeFolders: ["_templates"], downloadAssets: true, renameOnPull: true, syncProperties: true, folderNotes: true,
	subpageLinks: false, linkInFrontmatter: false, newNoteTarget: "auto", newNoteParentId: "",
};

function env(o: { server?: ServerOptions; settings?: Partial<EngineSettings>; noRoot?: boolean } = {}) {
	const server = new NotionServer(o.server);
	const api = new NotionApi(server.http, { token: "secret_test", version: "2026-12-01", rps: 1e6 });
	const vault = new ObsVault();
	const ui = new UI();
	const linkData = { pages: {} as Record<string, string>, folders: {} as Record<string, string> };
	const links = new LinkStore(linkData, () => {});
	vault.links = links;
	const storage = new MemStorage();
	const state = new SyncState(storage);
	const root = o.noRoot ? "" : server.userCreatePage(null, "Vault", "");
	const settings: EngineSettings = { ...BASE, rootPageId: root, ...o.settings };
	const engine = new SyncEngine(api, vault, state, settings, ui, links);
	return { server, api, vault, ui, links, linkData, state, storage, engine, root, settings };
}
type Env = ReturnType<typeof env>;

const body = (e: Env, p: string) => splitFrontmatter(e.vault.files.get(p) ?? "").body.replace(/\n$/, "");
const idOf = (e: Env, p: string) => e.engine.idOf(p)!;
const md = (e: Env, p: string) => e.server.keyMarkdown(idOf(e, p));
const statuses = (r: SyncResult[]) => r.map((x) => x.status).sort().join(",");
const noErrors = (r: SyncResult[]) => assert.ok(!r.some((x) => x.status === "error" || x.status === "conflict"), JSON.stringify(r.filter((x) => x.status === "error" || x.status === "conflict")));
const failedRequests = (e: Env) => e.server.log.filter((r) => r.status >= 400 && r.status !== 429);
const assertNoBadRequests = (e: Env) => assert.deepEqual(failedRequests(e).map((r) => `${r.method} ${r.path} ${r.status}`), []);
const writes = (e: Env) => e.server.log.filter((r) => r.method !== "GET" && !(r.method === "POST" && /\/search|\/query/.test(r.path)));

let pass = 0, fail = 0;
const only = process.env.ONLY;
async function t(name: string, fn: () => Promise<void>) {
	if (only && !name.includes(only)) return;
	try {
		await fn();
		pass++;
		console.log("✓", name);
	} catch (e) {
		fail++;
		console.log("✗", name);
		console.log(e);
		process.exitCode = 1;
	}
}

const RICH = `# Başlıq

Bir **qalın**, *kursiv*, ~~pozulmuş~~ söz və \`kod_bloku\` burada. JAVA_HOME dəyişəni.
İkinci sətir eyni paraqrafda.

| Ad | Dəyər |
| --- | --- |
| Port | 8080 |
| Host | \`localhost\` |

![[shekil.png|Şəkil 1]]

> [!tip] Məsləhət
> Callout **mətni**

- bir
- iki
	- iç

1. birinci
2. ikinci

\`\`\`bash
echo "salam_dünya"
\`\`\`

$$
E = mc^2
$$

Son paraqraf.`;

(async () => {
	// ------------------------------------------------------------------ push basics
	await t("push: new note is created with valid requests, image uploaded, note untouched", async () => {
		const e = env();
		e.vault.files.set("Kurslar/Dərs 1.md", RICH);
		e.vault.bins.set("_attachments/shekil.png", new Uint8Array([1, 2, 3]).buffer);
		const r = await e.engine.push("Kurslar/Dərs 1.md");
		assert.equal(r.status, "created", JSON.stringify(r));
		assertNoBadRequests(e);
		assert.equal(e.vault.files.get("Kurslar/Dərs 1.md"), RICH, "note must not get properties");
		const page = e.server.page(idOf(e, "Kurslar/Dərs 1.md"));
		const folder = e.server.page((page.parent as { page_id: string }).page_id);
		assert.equal(folder.title, "Kurslar");
		assert.equal((folder.parent as { page_id: string }).page_id, undash(e.root));
		const m = md(e, "Kurslar/Dərs 1.md");
		assert.match(m, /<b>qalın<\/b>/);
		assert.match(m, /JAVA\\_HOME/);
		assert.doesNotMatch(m, /NBASSET/);
		assert.match(m, /notion-file:\/\/[0-9a-f]{32}\/shekil\.png/);
		assert.equal([...e.server.uploads.values()].filter((u) => u.status === "uploaded").length, 1);
	});

	await t("push: second push without changes sends no writes; pull is a no-op", async () => {
		const e = env();
		e.vault.files.set("A.md", RICH);
		e.vault.bins.set("_attachments/shekil.png", new ArrayBuffer(3));
		await e.engine.push("A.md");
		e.server.log = [];
		const r = await e.engine.push("A.md");
		assert.equal(r.status, "unchanged", JSON.stringify(r));
		assert.equal(writes(e).length, 0, JSON.stringify(writes(e)));
		const before = e.vault.files.get("A.md");
		const p = await e.engine.pull(idOf(e, "A.md"));
		assert.ok(["unchanged", "pulled"].includes(p.status), JSON.stringify(p));
		assert.equal(e.vault.files.get("A.md"), before);
		assert.equal(writes(e).length, 0);
	});

	await t("push: editing one paragraph sends one small update_content; image block untouched", async () => {
		const e = env();
		e.vault.files.set("A.md", RICH);
		e.vault.bins.set("_attachments/shekil.png", new ArrayBuffer(3));
		await e.engine.push("A.md");
		const imgBefore = e.server.page(idOf(e, "A.md")).blocks.find((b) => b.k === "media")!.id;
		e.server.log = [];
		e.vault.files.set("A.md", RICH.replace("Son paraqraf.", "Son paraqraf (dəyişdi)."));
		const r = await e.engine.push("A.md");
		assert.equal(r.status, "pushed", JSON.stringify(r));
		assertNoBadRequests(e);
		const patches = e.server.log.filter((x) => x.method === "PATCH" && /markdown$/.test(x.path));
		assert.equal(patches.length, 1);
		const ups = patches[0].body.update_content.content_updates;
		assert.equal(ups.length, 1);
		assert.doesNotMatch(ups[0].old_str, /Başlıq|Port|amazonaws/);
		assert.equal(e.server.page(idOf(e, "A.md")).blocks.find((b) => b.k === "media")!.id, imgBefore);
		assert.equal(e.server.stats.recreatedFileBlocks, 0);
		assert.equal((await e.engine.push("A.md")).status, "unchanged");
	});

	await t("push: empty note (front matter only) and folder pages are created without markdown_version", async () => {
		const e = env();
		e.vault.files.set("Yeni qovluq/Alt/Boş.md", "---\ntags: [x]\n---\n");
		const r = await e.engine.push("Yeni qovluq/Alt/Boş.md");
		assert.equal(r.status, "created", JSON.stringify(r));
		assertNoBadRequests(e);
		for (const req of e.server.log.filter((x) => x.method === "POST" && x.path === "/pages")) assert.ok(!("markdown_version" in req.body) || "markdown" in req.body, JSON.stringify(req.body));
		assert.equal(e.vault.files.get("Yeni qovluq/Alt/Boş.md"), "---\ntags: [x]\n---\n");
		assert.equal((await e.engine.push("Yeni qovluq/Alt/Boş.md")).status, "unchanged");
		// Later the note gets content.
		e.vault.files.set("Yeni qovluq/Alt/Boş.md", "---\ntags: [x]\n---\nİndi mətn var.\n");
		const r2 = await e.engine.push("Yeni qovluq/Alt/Boş.md");
		assert.equal(r2.status, "pushed", JSON.stringify(r2));
		assertNoBadRequests(e);
		assert.equal(md(e, "Yeni qovluq/Alt/Boş.md"), "İndi mətn var.");
	});

	await t("push: whitespace-only note is treated as empty", async () => {
		const e = env();
		e.vault.files.set("Boşluq.md", "\n\n   \n");
		const r = await e.engine.push("Boşluq.md");
		assert.equal(r.status, "created", JSON.stringify(r));
		assertNoBadRequests(e);
	});


	// ------------------------------------------------------------------ pull basics
	const READBACK = (await import("fs")).readFileSync("test/fixtures/notion/readback.md", "utf8");

	await t("pull: real Notion markup → note; push afterwards sends nothing; second pull unchanged", async () => {
		const e = env();
		const id = e.server.userCreatePage(e.root, "Readback", READBACK);
		const r = await e.engine.pull(id);
		assert.equal(r.status, "pulled", JSON.stringify(r));
		assert.ok(e.vault.files.has("Readback.md"), [...e.vault.files.keys()].join(","));
		const b = body(e, "Readback.md");
		assert.match(b, /\*\*qalın\*\*/);
		assert.match(b, /> \[!tip\]/);
		assert.match(b, /%% col-start %%/);
		assert.doesNotMatch(b, /<td>|<b>/);
		e.server.log = [];
		const p = await e.engine.push("Readback.md");
		assert.equal(p.status, "unchanged", JSON.stringify(p));
		assert.equal(writes(e).length, 0, JSON.stringify(writes(e)));
		e.server.advance(300_000);
		const again = await e.engine.pull(id);
		assert.equal(again.status, "unchanged", JSON.stringify(again));
		assert.equal(body(e, "Readback.md"), b);
	});

	await t("pull: a Notion edit changes only that block of the note", async () => {
		const e = env();
		e.vault.files.set("A.md", RICH);
		e.vault.bins.set("_attachments/shekil.png", new ArrayBuffer(3));
		await e.engine.push("A.md");
		e.server.userEdit(idOf(e, "A.md"), (m) => m.replace("Callout <b>mətni</b>", "Callout <b>yeni</b> mətni"));
		const r = await e.engine.pull(idOf(e, "A.md"));
		assert.equal(r.status, "pulled", JSON.stringify(r));
		assert.equal(body(e, "A.md"), RICH.replace("Callout **mətni**", "Callout **yeni** mətni"));
		assert.equal((await e.engine.push("A.md")).status, "unchanged");
	});

	await t("pull: sub pages recursively → folders and folder notes", async () => {
		const e = env();
		const kurs = e.server.userCreatePage(e.root, "Kurs", "Kurs haqqında <b>məlumat</b>");
		const d1 = e.server.userCreatePage(kurs, "Dərs 1", "Mətn 1");
		e.server.userCreatePage(d1, "Əlavə", "Dərin mətn");
		const bos = e.server.userCreatePage(kurs, "Bölmə", "");
		e.server.userCreatePage(bos, "Dərs 2", "Mətn 2");
		const res = await e.engine.pullMany([kurs], { recursive: true });
		noErrors(res);
		assertNoBadRequests(e);
		const keys = [...e.vault.files.keys()].sort();
		assert.deepEqual(keys, ["Kurs/Bölmə/Dərs 2.md", "Kurs/Dərs 1/Dərs 1.md", "Kurs/Dərs 1/Əlavə.md", "Kurs/Kurs.md"], keys.join(" | "));
		assert.equal(body(e, "Kurs/Kurs.md"), "Kurs haqqında **məlumat**");
		// Push everything back: no writes.
		e.server.log = [];
		const back = await e.engine.pushMany(e.engine.notesIn(""));
		assert.ok(back.every((x) => x.status === "unchanged"), JSON.stringify(back));
		assert.equal(writes(e).length, 0, JSON.stringify(writes(e)));
	});

	await t("pull: empty page that only contains child pages becomes a folder", async () => {
		const e = env();
		const f = e.server.userCreatePage(e.root, "Qovluq səhifə", "");
		e.server.userCreatePage(f, "Uşaq", "uşaq mətni");
		const res = await e.engine.pullMany([f], { recursive: true });
		noErrors(res);
		assert.deepEqual([...e.vault.files.keys()], ["Qovluq səhifə/Uşaq.md"]);
		// A new note in that folder goes under the same page.
		e.vault.files.set("Qovluq səhifə/Yeni.md", "yeni");
		const r = await e.engine.push("Qovluq səhifə/Yeni.md");
		assert.equal(r.status, "created");
		assert.equal((e.server.page(idOf(e, "Qovluq səhifə/Yeni.md")).parent as { page_id: string }).page_id, undash(f));
	});

	await t("pull: whole workspace, then push of untouched vault does nothing", async () => {
		const e = env();
		const a = e.server.userCreatePage(e.root, "A səhifə", "A <b>mətn</b>\n\n- x\n- y");
		e.server.userCreatePage(a, "A1", "<toggle>\n<b>Sual</b>\n\nCavab\n</toggle>");
		e.server.userCreatePage(e.root, "B səhifə", "| a | b |\n| --- | --- |\n| 1 | 2 |");
		e.server.userCreatePage(null, "Kənar səhifə", "workspace səviyyəsində");
		const r1 = await e.engine.pullWorkspace({ conflictPolicy: "ask" });
		noErrors(r1);
		assertNoBadRequests(e);
		e.server.log = [];
		const r2 = await e.engine.pushMany(e.engine.notesIn(""));
		assert.ok(r2.every((x) => x.status === "unchanged"), JSON.stringify(r2));
		assert.equal(writes(e).length, 0);
		e.server.advance(600_000);
		const r3 = await e.engine.pullWorkspace({ conflictPolicy: "ask" });
		assert.ok(r3.every((x) => x.status === "unchanged" || x.status === "skipped"), JSON.stringify(r3));
		assert.equal(e.ui.conflicts.length, 0);
	});

	await t("pull: Notion-hosted image is downloaded once and kept on re-pull and push", async () => {
		const e = env();
		const id = e.server.userCreatePage(e.root, "Şəkilli", "Başlanğıc");
		e.server.userAddImage(id, "diagram.png", new Uint8Array([9, 9, 9]), "Diaqram");
		const r = await e.engine.pull(id);
		assert.equal(r.status, "pulled", JSON.stringify(r));
		assert.deepEqual([...e.vault.bins.keys()], ["_attachments/diagram.png"]);
		assert.match(body(e, "Şəkilli.md"), /!\[\[diagram\.png\|Diaqram\]\]/);
		e.server.userEdit(id, (m) => m.replace("Başlanğıc", "Başlanğıc (dəyişdi)"));
		await e.engine.pull(id);
		assert.equal(e.vault.bins.size, 1, [...e.vault.bins.keys()].join(","));
		e.server.log = [];
		assert.equal((await e.engine.push("Şəkilli.md")).status, "unchanged");
		assert.equal(writes(e).length, 0);
	});

	await t("pull: three pages with the same title under one parent end up in three different notes", async () => {
		const e = env();
		const par = e.server.userCreatePage(e.root, "Ana", "ana mətni");
		const ids = [1, 2, 3].map((i) => e.server.userCreatePage(par, "Eyni", `mətn ${i}`));
		const res = await e.engine.pullMany([par], { recursive: true, conflictPolicy: "remote" });
		noErrors(res);
		const paths = ids.map((id) => e.engine["links"].pathForId(id));
		assert.equal(new Set(paths).size, 3, JSON.stringify(paths));
		for (const [i, id] of ids.entries()) assert.equal(body(e, e.engine["links"].pathForId(id)!), `mətn ${i + 1}`);
		// Editing a disambiguated note must not rename its Notion page.
		const p2 = e.links.pathForId(ids[1])!;
		e.vault.files.set(p2, "mətn 2 dəyişdi\n");
		assert.equal((await e.engine.push(p2)).status, "pushed");
		assert.equal(e.server.page(ids[1]).title, "Eyni");
		assert.equal(e.server.keyMarkdown(ids[1]), "mətn 2 dəyişdi");
	});

	await t("pull: titles with : / ? and emoji become safe file names; push does not rename the page", async () => {
		const e = env();
		const id = e.server.userCreatePage(e.root, "Docker: nədir / necə? 🐳", "mətn");
		const r = await e.engine.pull(id);
		assert.equal(r.status, "pulled");
		const path = r.path!;
		assert.ok(!/[:?]/.test(path.split("/").pop()!) && !path.slice(0, -3).includes("/"), path);
		e.vault.files.set(path, e.vault.files.get(path)! + "\nəlavə\n");
		const p = await e.engine.push(path);
		assert.equal(p.status, "pushed");
		assert.equal(e.server.page(id).title, "Docker: nədir / necə? 🐳");
	});

	await t("pull: page renamed in Notion → note renamed, link kept", async () => {
		const e = env();
		e.vault.files.set("Köhnə ad.md", "mətn");
		await e.engine.push("Köhnə ad.md");
		const id = idOf(e, "Köhnə ad.md");
		e.server.userRename(id, "Yeni ad");
		e.server.userEdit(id, (m) => m + "\n\nyeni paraqraf");
		const r = await e.engine.pull(id);
		assert.equal(r.status, "pulled", JSON.stringify(r));
		assert.ok(e.vault.files.has("Yeni ad.md") && !e.vault.files.has("Köhnə ad.md"), [...e.vault.files.keys()].join(","));
		assert.equal(e.engine.idOf("Yeni ad.md"), id);
		assert.equal((await e.engine.push("Yeni ad.md")).status, "unchanged");
	});

	await t("selected database API query paginates beyond Notion's 100-row page size", async () => {
		const e = env();
		const { dsId } = e.server.createDatabase(e.root, "Large memories");
		for (let i = 0; i < 101; i++) e.server.createRow(dsId, `Memory ${i + 1}`, "");
		const rows = await e.api.queryDataSource(dsId);
		assert.equal(rows.length, 101);
		assert.equal(new Set(rows.map((p) => p.id)).size, 101);
		assert.equal(e.server.countRequests("POST", new RegExp("/data_sources/.*/query")), 2);
	});

	await t("selected standalone database: import every row and repeat without duplicate notes", async () => {
		const e = env({ settings: { dataSourceFolder: "99-Sync-Test" } });
		const { dsId } = e.server.createDatabase(e.root, "Memories");
		e.server.createRow(dsId, "Memory one", "First memory");
		e.server.createRow(dsId, "Memory two", "Second memory");
		const first = await e.engine.pullDataSource(dsId);
		noErrors(first);
		assert.equal(first.filter((r) => r.status === "pulled").length, 2, JSON.stringify(first));
		assert.ok([...e.vault.files.keys()].some((p) => p.startsWith("99-Sync-Test/") && p.endsWith("Memory one.md")));
		assert.ok([...e.vault.files.keys()].some((p) => p.startsWith("99-Sync-Test/") && p.endsWith("Memory two.md")));
		const second = await e.engine.pullDataSource(dsId);
		noErrors(second);
		assert.equal(second.filter((r) => r.status === "pulled").length, 0, JSON.stringify(second));
		assert.equal([...e.vault.files.keys()].filter((p) => /Memory (one|two)\.md$/.test(p)).length, 2);
	});

	await t("auto: selected standalone database rows are discovered and new rows pulled", async () => {
		const e = env({ settings: { dataSourceFolder: "99-Sync-Test" } });
		const { dsId } = e.server.createDatabase(e.root, "Memories");
		const since = e.server.now;
		const rowId = e.server.createRow(dsId, "New memory", "A new memory body");
		e.engine.updateSettings({ ...e.settings, dataSourceIds: [dsId] });
		const result = await e.engine.autoSync({ since, includeOld: false, push: false, pull: true });
		noErrors(result);
		assert.ok([...e.vault.files.keys()].some((p) => p.startsWith("99-Sync-Test/") && p.endsWith("New memory.md")), JSON.stringify(result));
		assert.match([...e.vault.files.entries()].find(([p]) => p.endsWith("New memory.md"))?.[1] ?? "", /A new memory body/);
		e.server.userEdit(rowId, (md) => md.replace("A new memory body", "Edited memory body"));
		const edited = await e.engine.autoSync({ since, includeOld: false, push: false, pull: true });
		noErrors(edited);
		assert.match([...e.vault.files.entries()].find(([p]) => p.endsWith("New memory.md"))?.[1] ?? "", /Edited memory body/);
	});

	await t("pull: database rows under a page become notes with properties", async () => {
		const e = env();
		const par = e.server.userCreatePage(e.root, "Layihə", "layihə");
		const { dbId, dsId } = e.server.createDatabase(par, "Tapşırıqlar", { Status: "select" });
		e.server.createRow(dsId, "Tapşırıq 1", "tapşırıq mətni", { Status: { name: "Done" } });
		const res = await e.engine.pullMany([par], { recursive: true });
		noErrors(res);
		assertNoBadRequests(e);
		const f = [...e.vault.files.keys()].find((k) => k.endsWith("Tapşırıq 1.md"))!;
		assert.ok(f, [...e.vault.files.keys()].join(","));
		assert.match(e.vault.files.get(f)!, /Status: Done/);
		void dbId;
		e.vault.files.set(f, e.vault.files.get(f)!.replace("Status: Done", "Status: Todo"));
		const p = await e.engine.push(f);
		assertNoBadRequests(e);
		assert.equal(p.status, "pushed", JSON.stringify(p));
		assert.deepEqual(e.server.page(idOf(e, f)).props.Status, { name: "Todo" });
	});


	// ------------------------------------------------------------------ both sides changed
	const THREE = "Birinci paraqraf\n\nİkinci paraqraf\n\nÜçüncü paraqraf\n\nDördüncü paraqraf";
	async function linked(e: Env, text = THREE, path = "M.md") {
		e.vault.files.set(path, text);
		const r = await e.engine.push(path);
		assert.equal(r.status, "created");
		return idOf(e, path);
	}

	await t("merge: different blocks changed on both sides → both changes on both sides", async () => {
		const e = env();
		const id = await linked(e);
		e.server.userEdit(id, (m) => m.replace("Dördüncü paraqraf", "Dördüncü (Notion)"));
		e.vault.files.set("M.md", THREE.replace("Birinci paraqraf", "Birinci (Obsidian)"));
		e.ui.answer = "merge";
		const r = await e.engine.sync("M.md");
		assert.equal(r.status, "merged", JSON.stringify(r));
		assertNoBadRequests(e);
		const want = "Birinci (Obsidian)\n\nİkinci paraqraf\n\nÜçüncü paraqraf\n\nDördüncü (Notion)";
		assert.equal(body(e, "M.md"), want);
		assert.equal(md(e, "M.md"), want);
		e.server.log = [];
		assert.equal((await e.engine.sync("M.md")).status, "unchanged");
		assert.equal(writes(e).length, 0);
	});

	await t("merge: insertions and deletions on both sides", async () => {
		const e = env();
		const id = await linked(e);
		// Notion: delete 2nd, append a new block at the end. Obsidian: insert at start, edit 3rd.
		e.server.userEdit(id, (m) => m.replace("İkinci paraqraf\n\n", "") + "\n\nSon (Notion)");
		e.vault.files.set("M.md", "Ən əvvəl (Obsidian)\n\n" + THREE.replace("Üçüncü paraqraf", "Üçüncü (Obsidian)"));
		e.ui.answer = "merge";
		const r = await e.engine.sync("M.md");
		assert.equal(r.status, "merged", JSON.stringify(r));
		const want = "Ən əvvəl (Obsidian)\n\nBirinci paraqraf\n\nÜçüncü (Obsidian)\n\nDördüncü paraqraf\n\nSon (Notion)";
		assert.equal(body(e, "M.md"), want);
		assert.equal(md(e, "M.md"), want);
	});

	await t("merge: Notion deletes a block that Obsidian did not touch, Obsidian deletes another", async () => {
		const e = env();
		const id = await linked(e);
		e.server.userEdit(id, (m) => m.replace("\n\nDördüncü paraqraf", ""));
		e.vault.files.set("M.md", THREE.replace("Birinci paraqraf\n\n", ""));
		e.ui.answer = "merge";
		const r = await e.engine.sync("M.md");
		assert.equal(r.status, "merged", JSON.stringify(r));
		assert.equal(body(e, "M.md"), "İkinci paraqraf\n\nÜçüncü paraqraf");
		assert.equal(md(e, "M.md"), "İkinci paraqraf\n\nÜçüncü paraqraf");
	});

	await t("merge: the same edit made on both sides is not a conflict", async () => {
		const e = env();
		const id = await linked(e);
		e.server.userEdit(id, (m) => m.replace("İkinci paraqraf", "İkinci <b>eyni</b>"));
		e.vault.files.set("M.md", THREE.replace("İkinci paraqraf", "İkinci **eyni**"));
		e.ui.answer = "merge";
		const r = await e.engine.sync("M.md");
		assert.ok(["merged", "pushed", "pulled"].includes(r.status), JSON.stringify(r));
		assert.equal(e.ui.regions.length, 0);
		assert.equal(body(e, "M.md"), THREE.replace("İkinci paraqraf", "İkinci **eyni**"));
		assert.equal(md(e, "M.md"), THREE.replace("İkinci paraqraf", "İkinci <b>eyni</b>"));
	});

	await t("merge: same block changed differently → asked per region (local / remote / both)", async () => {
		for (const choice of ["local", "remote", "both"] as RegionChoice[]) {
			const e = env();
			const id = await linked(e);
			e.server.userEdit(id, (m) => m.replace("İkinci paraqraf", "İkinci (Notion)").replace("Dördüncü paraqraf", "Dördüncü (Notion)"));
			e.vault.files.set("M.md", THREE.replace("İkinci paraqraf", "İkinci (Obsidian)"));
			e.ui.answer = "merge";
			e.ui.regionAnswer = [choice];
			const r = await e.engine.sync("M.md");
			assert.equal(r.status, "merged", choice + JSON.stringify(r));
			assert.equal(e.ui.regions.length, 1);
			const mid = choice === "local" ? "İkinci (Obsidian)" : choice === "remote" ? "İkinci (Notion)" : "İkinci (Obsidian)\n\nİkinci (Notion)";
			const want = `Birinci paraqraf\n\n${mid}\n\nÜçüncü paraqraf\n\nDördüncü (Notion)`;
			assert.equal(body(e, "M.md"), want, choice);
			assert.equal(md(e, "M.md"), want, choice);
		}
	});

	await t("conflict dialog: keep Obsidian / keep Notion / link only / skip", async () => {
		for (const choice of ["local", "remote", "link", "skip"] as const) {
			const e = env();
			const id = await linked(e);
			e.server.userEdit(id, (m) => m.replace("İkinci paraqraf", "İkinci (Notion)"));
			const local = THREE.replace("İkinci paraqraf", "İkinci (Obsidian)");
			e.vault.files.set("M.md", local);
			e.ui.answer = choice;
			const r = await e.engine.sync("M.md");
			assertNoBadRequests(e);
			assert.equal(e.ui.conflicts.length, 1);
			assert.equal(e.ui.conflicts[0].kind, "both-changed");
			assert.equal(e.ui.conflicts[0].canMerge, true);
			const n = md(e, "M.md");
			if (choice === "local") {
				assert.equal(r.status, "pushed", JSON.stringify(r));
				assert.equal(n, local);
			} else if (choice === "remote") {
				assert.equal(r.status, "pulled", JSON.stringify(r));
				assert.equal(body(e, "M.md"), THREE.replace("İkinci paraqraf", "İkinci (Notion)"));
			} else {
				assert.equal(r.status, choice === "link" ? "linked" : "skipped", JSON.stringify(r));
				assert.equal(body(e, "M.md"), local);
				assert.equal(n, THREE.replace("İkinci paraqraf", "İkinci (Notion)"));
			}
		}
	});

	await t("merge: child page created in Notion while the parent's last block was edited locally", async () => {
		const e = env();
		const id = await linked(e, THREE, "Kurs/Kurs.md");
		e.server.userCreatePage(id, "Yeni dərs", "dərs mətni");
		e.vault.files.set("Kurs/Kurs.md", THREE.replace("Dördüncü paraqraf", "Dördüncü (Obsidian)"));
		const res = await e.engine.autoSync({ since: e.server.now - 600_000, includeOld: false, push: true, pull: true });
		noErrors(res);
		assert.equal(body(e, "Kurs/Kurs.md"), THREE.replace("Dördüncü paraqraf", "Dördüncü (Obsidian)"));
		assert.match(md(e, "Kurs/Kurs.md"), /Dördüncü \(Obsidian\)\n\n<page url=/);
		assert.ok(e.vault.files.has("Kurs/Yeni dərs.md"), [...e.vault.files.keys()].join(","));
	});

	await t("same minute: a Notion edit made in the same minute as the last sync is still pulled", async () => {
		const e = env();
		const id = await linked(e);
		e.server.userEdit(id, (m) => m.replace("İkinci paraqraf", "İkinci (eyni dəqiqədə)"), { keepTime: true });
		const r = await e.engine.sync("M.md");
		assert.equal(r.status, "pulled", JSON.stringify(r));
		assert.match(body(e, "M.md"), /eyni dəqiqədə/);
	});

	await t("same minute: autoSync and pull also see same-minute Notion edits", async () => {
		const e = env();
		const id = await linked(e);
		e.server.userEdit(id, (m) => m.replace("İkinci paraqraf", "İkinci (eyni dəqiqədə)"), { keepTime: true });
		const res = await e.engine.autoSync({ since: e.server.now, includeOld: false, push: true, pull: true });
		noErrors(res);
		assert.match(body(e, "M.md"), /eyni dəqiqədə/);
		e.server.userEdit(id, (m) => m.replace("Üçüncü paraqraf", "Üçüncü (yenə)"), { keepTime: true });
		const p = await e.engine.pull(id);
		assert.equal(p.status, "pulled", JSON.stringify(p));
		assert.match(body(e, "M.md"), /Üçüncü \(yenə\)/);
	});


	// ------------------------------------------------------------------ automatic sync
	const auto = (e: Env, since: number, extra: Partial<{ includeOld: boolean; push: boolean; pull: boolean }> = {}) =>
		e.engine.autoSync({ since, includeOld: false, push: true, pull: true, ...extra });
	const titleOf = (e: Env, id: string) => e.server.page(id).title;
	const parentOf = (e: Env, id: string) => (e.server.page(id).parent as { page_id: string }).page_id;

	await t("auto: new notes → same path in Notion, new pages → same path in vault; second run writes nothing", async () => {
		const e = env();
		e.vault.files.set("a/b/Mövcud.md", "mövcud");
		await e.engine.push("a/b/Mövcud.md");
		const bId = parentOf(e, idOf(e, "a/b/Mövcud.md"));
		const aId = parentOf(e, bId);
		const since = e.server.now;
		e.server.advance(60_000);
		e.vault.files.set("a/b/Yeni yerli.md", "yerli mətn"); e.vault.touch("a/b/Yeni yerli.md", e.server.now);
		e.vault.files.set("c/d/Dərin.md", "dərin"); e.vault.touch("c/d/Dərin.md", e.server.now);
		e.vault.files.set("Köhnə.md", "köhnə qeyd"); e.vault.touch("Köhnə.md", since - 86400_000);
		e.vault.files.set("_templates/Şablon.md", "şablon"); e.vault.touch("_templates/Şablon.md", e.server.now);
		e.server.userCreatePage(bId, "salam", "Salam <b>Notion</b>");
		const x = e.server.userCreatePage(aId, "x", "");
		e.server.userCreatePage(x, "y", "Y mətni");
		const res = await auto(e, since);
		noErrors(res);
		assertNoBadRequests(e);
		assert.equal(parentOf(e, idOf(e, "a/b/Yeni yerli.md")), bId);
		const dPage = parentOf(e, idOf(e, "c/d/Dərin.md"));
		assert.equal(titleOf(e, dPage), "d");
		assert.equal(titleOf(e, parentOf(e, dPage)), "c");
		assert.equal(parentOf(e, parentOf(e, dPage)), undash(e.root));
		assert.equal(e.engine.idOf("Köhnə.md"), null);
		assert.equal(e.engine.idOf("_templates/Şablon.md"), null);
		assert.equal(body(e, "a/b/salam.md"), "Salam **Notion**");
		assert.equal(body(e, "a/x/y.md"), "Y mətni");
		e.server.log = [];
		const res2 = await auto(e, since);
		assert.ok(res2.every((r) => r.status === "unchanged" || r.status === "skipped"), JSON.stringify(res2));
		assert.deepEqual(writes(e).map((w) => `${w.method} ${w.path}`), []);
		const res3 = await auto(e, since);
		assert.ok(res3.every((r) => r.status === "unchanged" || r.status === "skipped"), JSON.stringify(res3));
	});

	await t("auto: linked notes changed on one side go the right way", async () => {
		const e = env();
		e.vault.files.set("L.md", "yerli\n\nikinci");
		e.vault.files.set("R.md", "uzaq\n\nikinci");
		await e.engine.pushMany(["L.md", "R.md"]);
		const since = e.server.now;
		e.vault.files.set("L.md", "yerli dəyişdi\n\nikinci");
		e.server.userEdit(idOf(e, "R.md"), (m) => m.replace("uzaq", "uzaq dəyişdi"));
		const res = await auto(e, since);
		noErrors(res);
		assert.equal(md(e, "L.md"), "yerli dəyişdi\n\nikinci");
		assert.equal(body(e, "R.md"), "uzaq dəyişdi\n\nikinci");
		e.server.log = [];
		const again = await auto(e, since);
		assert.ok(again.every((r) => r.status === "unchanged"), JSON.stringify(again));
		assert.equal(writes(e).length, 0);
	});

	await t("auto: both changed on different blocks → merged on both sides", async () => {
		const e = env();
		const id = await linked(e);
		e.server.userEdit(id, (m) => m.replace("İkinci paraqraf", "İkinci (Notion)"));
		e.vault.files.set("M.md", THREE.replace("Dördüncü paraqraf", "Dördüncü (Obsidian)").replace("Birinci paraqraf\n\n", ""));
		const res = await auto(e, e.server.now);
		noErrors(res);
		const want = "İkinci (Notion)\n\nÜçüncü paraqraf\n\nDördüncü (Obsidian)";
		assert.equal(body(e, "M.md"), want);
		assert.equal(md(e, "M.md"), want);
		assert.equal(e.ui.conflicts.length + e.ui.regions.length, 0, "never asks in automatic mode");
	});

	await t("auto: overlapping changes → conflict, nothing overwritten, repeatable; manual resolve clears it", async () => {
		const e = env();
		const id = await linked(e);
		e.server.userEdit(id, (m) => m.replace("İkinci paraqraf", "İkinci (Notion)"));
		const local = THREE.replace("İkinci paraqraf", "İkinci (Obsidian)");
		e.vault.files.set("M.md", local);
		const remote = e.server.keyMarkdown(id);
		e.server.log = [];
		for (let k = 0; k < 2; k++) {
			const res = await auto(e, e.server.now);
			assert.ok(res.some((r) => r.status === "conflict" && r.path === "M.md"), JSON.stringify(res));
			assert.equal(e.vault.files.get("M.md"), local);
			assert.equal(e.server.keyMarkdown(id), remote);
		}
		assert.deepEqual(writes(e).map((w) => `${w.method} ${w.path}`), []);
		assert.equal(e.ui.conflicts.length + e.ui.regions.length, 0);
		e.ui.answer = "merge";
		e.ui.regionAnswer = ["local"];
		assert.equal((await e.engine.sync("M.md")).status, "merged");
		assert.equal(md(e, "M.md"), local);
		const after = await auto(e, e.server.now);
		assert.ok(after.every((r) => r.status === "unchanged"), JSON.stringify(after));
	});

	await t("auto: a note being typed in is left alone", async () => {
		const e = env();
		e.vault.isOpen = (p: string) => p === "Açıq.md";
		e.vault.files.set("Açıq.md", "yazıram");
		e.vault.times.set("Açıq.md", { ctime: Date.now(), mtime: Date.now() });
		const res = await auto(e, Date.now() - 1000);
		assert.equal(e.engine.idOf("Açıq.md"), null, JSON.stringify(res));
	});

	await t("auto: push/pull switches are honoured", async () => {
		const e = env();
		const since = e.server.now;
		e.vault.files.set("Yerli.md", "yerli"); e.vault.touch("Yerli.md", e.server.now + 1000);
		e.server.userCreatePage(e.root, "Uzaq", "uzaq");
		await auto(e, since, { push: false });
		assert.equal(e.engine.idOf("Yerli.md"), null);
		assert.ok(e.vault.files.has("Uzaq.md"));
		await auto(e, since, { pull: false });
		assert.ok(e.engine.idOf("Yerli.md"));
	});

	await t("auto: a page created in Notion in the same minute auto sync was enabled is still pulled", async () => {
		const e = env();
		e.server.advance(30_000 - (e.server.now % 60_000) + 1); // :30 past the minute
		const since = e.server.now;
		e.server.advance(5_000);
		e.server.userCreatePage(e.root, "Tez yaradılmış", "mətn", { keepTime: true });
		const res = await auto(e, since);
		noErrors(res);
		assert.ok(e.vault.files.has("Tez yaradılmış.md"), JSON.stringify(res));
	});

	await t("auto: a linked note deleted in Obsidian is not re-created from Notion", async () => {
		const e = env();
		const since = e.server.now;
		e.server.advance(60_000);
		e.vault.files.set("Silinəcək.md", "mətn"); e.vault.touch("Silinəcək.md", e.server.now);
		await auto(e, since);
		const id = idOf(e, "Silinəcək.md");
		e.vault.remove("Silinəcək.md");
		const res = await auto(e, since);
		noErrors(res);
		assert.ok(!e.vault.files.has("Silinəcək.md"), "deleted note came back: " + JSON.stringify(res));
		assert.ok(!e.server.page(id).inTrash, "Notion page is never deleted");
	});

	await t("auto: pages in Notion's trash are ignored; their linked notes stay", async () => {
		const e = env();
		const id = await linked(e);
		e.server.userTrash(id);
		const res = await auto(e, e.server.now - 600_000, { includeOld: true });
		noErrors(res);
		assert.equal(body(e, "M.md"), THREE);
		assert.equal(e.engine.idOf("M.md"), id);
		assert.ok(![...e.server.pages.values()].some((p) => p.title === "M" && !p.inTrash), "no replacement page created");
	});

	// ------------------------------------------------------------------ workspace root mode
	await t("workspace mode: top-level folders map to top-level pages (even with >100 search hits), others go to the fallback", async () => {
		const e = env({ noRoot: true, settings: { rootMode: "workspace" } });
		const inbox = e.server.userCreatePage(null, "00 Inbox", "");
		const kube = e.server.userCreatePage(null, "Kubernetes", "");
		e.engine.updateSettings({ ...e.settings, rootMode: "workspace", fallbackParentId: inbox });
		for (let i = 0; i < 130; i++) e.server.userCreatePage(inbox, `Kubernetes qeyd ${i}`, "x");
		e.vault.files.set("Kubernetes/Pod.md", "pod");
		e.vault.files.set("Yeni bölmə/Qeyd.md", "qeyd");
		e.vault.files.set("Kökdə.md", "kök");
		const res = await e.engine.pushMany(["Kubernetes/Pod.md", "Yeni bölmə/Qeyd.md", "Kökdə.md"]);
		noErrors(res);
		assertNoBadRequests(e);
		assert.equal(parentOf(e, idOf(e, "Kubernetes/Pod.md")), undash(kube));
		const nb = parentOf(e, idOf(e, "Yeni bölmə/Qeyd.md"));
		assert.equal(titleOf(e, nb), "Yeni bölmə");
		assert.equal(parentOf(e, nb), undash(inbox));
		assert.equal(parentOf(e, idOf(e, "Kökdə.md")), undash(inbox));
		// Pulling a new page under the top-level page lands in the matching folder.
		e.server.userCreatePage(kube, "Service", "svc");
		const r2 = await auto(e, e.server.now - 60_000);
		noErrors(r2);
		assert.ok(e.vault.files.has("Kubernetes/Service.md"), [...e.vault.files.keys()].filter((k) => !k.includes("qeyd")).join(","));
	});

	await t("search pagination: workspace pull and overview see every page across many result pages", async () => {
		const e = env({ server: { searchPageSize: 7 } });
		for (let i = 0; i < 30; i++) e.server.userCreatePage(e.root, `Səhifə ${i}`, `mətn ${i}`, { keepTime: true });
		const res = await e.engine.pullWorkspace({ conflictPolicy: "ask" });
		noErrors(res);
		for (let i = 0; i < 30; i++) assert.ok(e.vault.files.has(`Səhifə ${i}.md`), `Səhifə ${i}`);
		const ov = await e.engine.overview();
		assert.equal(ov.linked.length, 30);
		assert.equal(ov.localOnly.length, 0);
	});


	// ------------------------------------------------------------------ renames, moves, deletes
	await t("rename: renaming a note renames the page; the parent folder note stays unchanged", async () => {
		const e = env();
		e.vault.files.set("Kurs/Kurs.md", "Kurs mətni");
		e.vault.files.set("Kurs/Dərs.md", "dərs");
		await e.engine.pushMany(["Kurs/Kurs.md", "Kurs/Dərs.md"]);
		const kurs = idOf(e, "Kurs/Kurs.md"), ders = idOf(e, "Kurs/Dərs.md");
		assert.equal(parentOf(e, ders), undash(kurs), "child note lives under the folder note's page");
		await e.vault.rename("Kurs/Dərs.md", "Kurs/Dərs 1 - Giriş.md");
		assert.equal(e.engine.idOf("Kurs/Dərs 1 - Giriş.md"), ders);
		e.vault.files.set("Kurs/Dərs 1 - Giriş.md", "dərs (yeni)");
		const r = await e.engine.push("Kurs/Dərs 1 - Giriş.md");
		assert.equal(r.status, "pushed", JSON.stringify(r));
		assert.equal(titleOf(e, ders), "Dərs 1 - Giriş");
		// The parent's markdown changed (child title) but the folder note must sync quietly.
		const res = await e.engine.syncMany(["Kurs/Kurs.md"], { conflictPolicy: "ask" });
		noErrors(res);
		assert.equal(e.ui.conflicts.length, 0);
		assert.equal(body(e, "Kurs/Kurs.md"), "Kurs mətni");
	});

	await t("rename: title-only rename (no content change) is pushed too", async () => {
		const e = env();
		e.vault.files.set("Ad.md", "mətn");
		await e.engine.push("Ad.md");
		const id = idOf(e, "Ad.md");
		await e.vault.rename("Ad.md", "Yeni Ad.md");
		const r = await e.engine.push("Yeni Ad.md");
		assert.ok(["pushed", "unchanged"].includes(r.status), JSON.stringify(r));
		assert.equal(titleOf(e, id), "Yeni Ad", "page title follows the note name");
	});

	await t("move: moving a note or a folder keeps links; new notes in a renamed folder go to the same page", async () => {
		const e = env();
		e.vault.files.set("Köhnə/A.md", "a");
		await e.engine.push("Köhnə/A.md");
		const a = idOf(e, "Köhnə/A.md");
		const folderPage = parentOf(e, a);
		e.vault.moveFolder("Köhnə", "Təzə");
		assert.equal(e.engine.idOf("Təzə/A.md"), a);
		e.vault.files.set("Təzə/B.md", "b");
		const r = await e.engine.push("Təzə/B.md");
		assert.equal(r.status, "created");
		assert.equal(parentOf(e, idOf(e, "Təzə/B.md")), folderPage);
		assert.equal(titleOf(e, folderPage), "Təzə", "folder page renamed with the folder");
		await e.vault.rename("Təzə/A.md", "Başqa/A.md");
		e.vault.files.set("Başqa/A.md", "a dəyişdi");
		assert.equal((await e.engine.push("Başqa/A.md")).status, "pushed");
		assert.equal(e.server.keyMarkdown(a), "a dəyişdi");
	});

	await t("delete: deleting notes/folders removes links, never deletes in Notion; overview shows Notion-only", async () => {
		const e = env();
		e.vault.files.set("Q/A.md", "a");
		e.vault.files.set("Q/B.md", "b");
		e.vault.files.set("C.md", "c");
		await e.engine.pushMany(["Q/A.md", "Q/B.md", "C.md"]);
		const ids = ["Q/A.md", "Q/B.md", "C.md"].map((p) => idOf(e, p));
		e.vault.remove("Q");
		e.vault.remove("C.md");
		assert.equal(e.links.entries().length, 0);
		const ov = await e.engine.overview();
		for (const id of ids) {
			assert.ok(!e.server.page(id).inTrash);
			assert.ok(ov.notionOnly.some((p) => undash(p.id) === id), "Notion-only: " + id);
		}
		assert.equal(ov.linked.length, 0);
		// Pulling one back restores the note.
		const r = await e.engine.pull(ids[0]);
		assert.equal(r.status, "pulled", JSON.stringify(r));
		assert.equal(body(e, r.path!), "a");
	});

	await t("same note name in two folders → two pages; a fresh vault gets both back at the right paths", async () => {
		const e = env();
		e.vault.files.set("Kubernetes/Giriş.md", "k8s giriş");
		e.vault.files.set("Docker/Giriş.md", "docker giriş");
		await e.engine.pushMany(["Kubernetes/Giriş.md", "Docker/Giriş.md"]);
		assert.notEqual(idOf(e, "Kubernetes/Giriş.md"), idOf(e, "Docker/Giriş.md"));
		const f = env();
		f.server.pages = e.server.pages;
		f.server.uploads = e.server.uploads;
		f.engine.updateSettings({ ...f.settings, rootPageId: e.root });
		const res = await f.engine.pullMany([e.root], { recursive: true });
		noErrors(res);
		assert.equal(body(f, "Kubernetes/Giriş.md"), "k8s giriş");
		assert.equal(body(f, "Docker/Giriş.md"), "docker giriş");
	});

	await t("folder notes: Folder/Folder.md pushed after its children becomes the folder page (no duplicate)", async () => {
		const e = env();
		e.vault.files.set("Bölmə/Uşaq.md", "uşaq");
		await e.engine.push("Bölmə/Uşaq.md");
		const folderPage = parentOf(e, idOf(e, "Bölmə/Uşaq.md"));
		e.vault.files.set("Bölmə/Bölmə.md", "Bölmənin öz mətni");
		const r = await e.engine.push("Bölmə/Bölmə.md");
		assert.ok(["pushed", "linked"].includes(r.status), JSON.stringify(r));
		assert.equal(idOf(e, "Bölmə/Bölmə.md"), folderPage);
		assert.equal(e.server.findByTitle("Bölmə").length, 1);
		assert.match(e.server.keyMarkdown(folderPage), /^Bölmənin öz mətni\n\n<page url=/);
		e.vault.files.set("Bölmə/İkinci.md", "ikinci");
		await e.engine.push("Bölmə/İkinci.md");
		assert.equal(parentOf(e, idOf(e, "Bölmə/İkinci.md")), folderPage);
	});

	await t("folder notes: a folder note pushed first hosts its children", async () => {
		const e = env();
		e.vault.files.set("X/X.md", "x");
		e.vault.files.set("X/Y/Y.md", "y");
		e.vault.files.set("X/Y/Z.md", "z");
		const res = await e.engine.pushMany(["X/Y/Z.md", "X/Y/Y.md", "X/X.md"]);
		noErrors(res);
		assert.equal(parentOf(e, idOf(e, "X/Y/Z.md")), idOf(e, "X/Y/Y.md"));
		assert.equal(parentOf(e, idOf(e, "X/Y/Y.md")), idOf(e, "X/X.md"));
		assert.equal(e.server.findByTitle("X").length + e.server.findByTitle("Y").length, 2);
	});

	await t("page linked to two notes: pull into B steals the link from A; A then gets its own page", async () => {
		const e = env();
		e.vault.files.set("A.md", "A mətni");
		await e.engine.push("A.md");
		const id = idOf(e, "A.md");
		e.vault.files.set("B.md", "");
		const r = await e.engine.pullInto("B.md", id);
		assert.equal(r.status, "pulled", JSON.stringify(r));
		const bPath = r.path!;
		assert.equal(e.engine.idOf(bPath), id);
		assert.equal(e.engine.idOf("A.md"), null);
		e.vault.files.set("A.md", "A mətni dəyişdi");
		const r2 = await e.engine.push("A.md");
		assert.equal(r2.status, "created", JSON.stringify(r2));
		assert.notEqual(idOf(e, "A.md"), id);
		assert.equal(e.server.keyMarkdown(id), "A mətni", "B's page untouched by A");
	});

	await t("push into an existing page and pull a page into an existing note", async () => {
		const e = env();
		const pg = e.server.userCreatePage(e.root, "Mövcud səhifə", "Köhnə mətn\n\nOrtaq paraqraf");
		e.vault.files.set("Yeni.md", "Yeni mətn\n\nOrtaq paraqraf");
		e.ui.answer = "local";
		const r = await e.engine.pushInto("Yeni.md", pg);
		assert.equal(r.status, "pushed", JSON.stringify(r));
		assert.equal(e.server.keyMarkdown(pg), "Yeni mətn\n\nOrtaq paraqraf");
		assert.equal(titleOf(e, pg), "Yeni");
		const pg2 = e.server.userCreatePage(e.root, "Mənbə", "<callout icon=\"💡\" color=\"green_bg\">\n<b>Qeyd</b>\n\nMətn\n</callout>");
		e.vault.files.set("Hədəf.md", "---\ncssclasses: [x]\n---\nKöhnə yerli mətn\n");
		e.ui.answer = "remote";
		const r2 = await e.engine.pullInto("Hədəf.md", pg2);
		assert.equal(r2.status, "pulled", JSON.stringify(r2));
		const path = r2.path!;
		assert.match(e.vault.files.get(path)!, /cssclasses/);
		assert.match(body(e, path), /> \[!tip\] Qeyd\n> Mətn/);
		assert.equal(e.engine.idOf(path), undash(pg2));
	});

	await t("new note target: ask → under a chosen page (remembered for the folder) / cancel", async () => {
		const e = env({ settings: { newNoteTarget: "ask" } });
		const target = e.server.userCreatePage(e.root, "Seçilmiş", "");
		e.vault.files.set("Q/Bir.md", "bir");
		e.vault.files.set("Q/İki.md", "iki");
		e.vault.files.set("Q/Üç.md", "üç");
		e.ui.target = { kind: "under", pageId: target, remember: true };
		assert.equal((await e.engine.push("Q/Bir.md")).status, "created");
		assert.equal(parentOf(e, idOf(e, "Q/Bir.md")), undash(target));
		e.ui.target = { kind: "auto" };
		assert.equal((await e.engine.push("Q/İki.md")).status, "created");
		assert.equal(parentOf(e, idOf(e, "Q/İki.md")), undash(target), "remembered folder target is used by auto");
		e.ui.target = { kind: "cancel" };
		const before = e.server.pages.size;
		assert.equal((await e.engine.push("Q/Üç.md")).status, "skipped");
		assert.equal(e.server.pages.size, before);
	});

	await t("front matter: old notion-id/url properties are migrated out; linkInFrontmatter writes them", async () => {
		const e = env();
		const id = e.server.userCreatePage(e.root, "Köhnə link", "mətn");
		e.vault.files.set("Köhnə link.md", `---\nnotion-id: ${id}\nnotion-url: https://www.notion.so/${id}\ntags: a\n---\nmətn\n`);
		const n = await e.engine.migrateFrontmatterLinks();
		assert.equal(n, 1);
		assert.equal(e.engine.idOf("Köhnə link.md"), undash(id));
		assert.doesNotMatch(e.vault.files.get("Köhnə link.md")!, /notion-(id|url)/);
		assert.match(e.vault.files.get("Köhnə link.md")!, /tags: a/);
		const r = await e.engine.push("Köhnə link.md");
		assert.ok(["linked", "unchanged"].includes(r.status), JSON.stringify(r));
		const f = env({ settings: { linkInFrontmatter: true } });
		f.vault.files.set("P.md", "p");
		await f.engine.push("P.md");
		assert.match(f.vault.files.get("P.md")!, /notion-id: [0-9a-f]{32}/);
		assert.match(f.vault.files.get("P.md")!, /notion-url: https:\/\/www\.notion\.so\//);
	});

	await t("overview: Obsidian-only, Notion-only and linked states after each operation", async () => {
		const e = env();
		e.vault.files.set("Bağlı.md", "x");
		await e.engine.push("Bağlı.md");
		e.vault.files.set("Yalnız yerli.md", "y");
		const np = e.server.userCreatePage(e.root, "Yalnız Notion", "z");
		let ov = await e.engine.overview();
		assert.deepEqual(ov.localOnly, ["Yalnız yerli.md"]);
		assert.deepEqual(ov.notionOnly.map((p) => undash(p.id)), [undash(np)], "root/folder pages are not listed: " + ov.notionOnly.map((p) => (p.properties.title as any).title[0].plain_text).join(","));
		let l = ov.linked.find((x) => x.path === "Bağlı.md")!;
		assert.deepEqual([l.local, l.remote, l.missing], [false, false, false]);
		e.vault.files.set("Bağlı.md", "x dəyişdi");
		ov = await e.engine.overview();
		l = ov.linked.find((x) => x.path === "Bağlı.md")!;
		assert.deepEqual([l.local, l.remote], [true, false]);
		await e.engine.push("Bağlı.md");
		e.server.userEdit(idOf(e, "Bağlı.md"), (m) => m + "\n\nNotion-dan");
		ov = await e.engine.overview();
		l = ov.linked.find((x) => x.path === "Bağlı.md")!;
		assert.deepEqual([l.local, l.remote], [false, true]);
		await e.engine.pull(idOf(e, "Bağlı.md"));
		await e.engine.push("Yalnız yerli.md");
		await e.engine.pull(np);
		ov = await e.engine.overview();
		assert.deepEqual([ov.localOnly.length, ov.notionOnly.length, ov.linked.length], [0, 0, 3]);
		assert.ok(ov.linked.every((x) => !x.local && !x.remote && !x.missing), JSON.stringify(ov.linked));
		e.server.userTrash(idOf(e, "Bağlı.md"));
		ov = await e.engine.overview();
		assert.equal(ov.linked.find((x) => x.path === "Bağlı.md")!.missing, true);
	});


	await t("rename both ways in auto sync: note renamed → page renamed; page renamed → note renamed", async () => {
		const e = env();
		e.vault.files.set("Bir.md", "bir");
		e.vault.files.set("İki.md", "iki");
		await e.engine.pushMany(["Bir.md", "İki.md"]);
		const one = idOf(e, "Bir.md"), two = idOf(e, "İki.md");
		await e.vault.rename("Bir.md", "Bir (yeni).md");
		e.server.userRename(two, "İki (Notion)");
		const res = await auto(e, e.server.now);
		noErrors(res);
		assert.equal(titleOf(e, one), "Bir (yeni)");
		assert.ok(e.vault.files.has("İki (Notion).md") && !e.vault.files.has("İki.md"), [...e.vault.files.keys()].join(","));
		assert.equal(e.engine.idOf("İki (Notion).md"), two);
		e.server.log = [];
		const again = await auto(e, e.server.now);
		assert.ok(again.every((r) => r.status === "unchanged"), JSON.stringify(again));
		assert.equal(writes(e).length, 0);
	});

	await t("rename in Notion + edit in Obsidian: Notion's new title is kept and the note follows it", async () => {
		const e = env();
		e.vault.files.set("Qeyd.md", "birinci\n\nikinci");
		await e.engine.push("Qeyd.md");
		const id = idOf(e, "Qeyd.md");
		e.server.userRename(id, "Qeyd (adı dəyişdi)");
		e.vault.files.set("Qeyd.md", "birinci\n\nikinci (yerli)");
		const r = await e.engine.sync("Qeyd.md");
		assert.equal(r.status, "pushed", JSON.stringify(r));
		assert.equal(titleOf(e, id), "Qeyd (adı dəyişdi)");
		assert.equal(e.server.keyMarkdown(id), "birinci\n\nikinci (yerli)");
		assert.equal(e.engine.idOf("Qeyd (adı dəyişdi).md"), id);
	});

	await t("move without rename does not touch the page title and is not re-checked forever", async () => {
		const e = env();
		e.vault.files.set("A/Qeyd.md", "mətn");
		await e.engine.push("A/Qeyd.md");
		const id = idOf(e, "A/Qeyd.md");
		await e.vault.rename("A/Qeyd.md", "B/Qeyd.md");
		e.server.log = [];
		const r = await e.engine.pushMany(["B/Qeyd.md"]);
		assert.equal(r[0].status, "unchanged", JSON.stringify(r));
		assert.equal(writes(e).length, 0);
		assert.equal(titleOf(e, id), "Qeyd");
		e.server.log = [];
		await e.engine.pushMany(["B/Qeyd.md"]);
		assert.equal(e.server.log.length, 0, "second run uses the cheap local check");
	});

	// ------------------------------------------------------------------ custom locations
	await t("custom Notion path: real requests, missing pages created once even with search lag", async () => {
		const e = env({ noRoot: true, server: { searchLagMs: 3_600_000 }, settings: { rootMode: "workspace" } });
		e.server.advance(7_200_000);
		const courses = e.server.userCreatePage(null, "10 Courses", "");
		const inbox = e.server.userCreatePage(null, "00 Inbox", "");
		e.server.advance(7_200_000);
		e.settings.fallbackParentId = inbox;
		e.vault.files.set("X/Bir.md", "bir **qalın**"); e.vault.files.set("X/İki.md", "iki"); e.vault.files.set("Y/Üç.md", "üç");
		const target: TargetChoice = { kind: "path", segments: ["10 Courses", "Kubernetes", "Notlar"] };
		const r = await e.engine.pushMany(["X/Bir.md", "X/İki.md"], { target });
		noErrors(r); assertNoBadRequests(e);
		const notlar = parentOf(e, idOf(e, "X/Bir.md"));
		assert.equal(parentOf(e, idOf(e, "X/İki.md")), notlar);
		assert.equal(e.server.page(notlar).title, "Notlar");
		const kube = parentOf(e, notlar);
		assert.equal(e.server.page(kube).title, "Kubernetes"); assert.equal(parentOf(e, kube), undash(courses));
		// A later push in a new run finds the pages through their parents (search still lags behind).
		e.ui.target = { kind: "path", segments: ["10 Courses", "Kubernetes", "Notlar"] };
		e.settings.newNoteTarget = "ask";
		const r3 = await e.engine.push("Y/Üç.md");
		assert.equal(r3.status, "created"); assert.equal(e.ui.targetsAsked, 1);
		assert.equal(parentOf(e, idOf(e, "Y/Üç.md")), notlar);
		const count = (t: string) => [...e.server.pages.values()].filter((p) => p.title === t && !p.inTrash).length;
		assert.equal(count("Kubernetes"), 1); assert.equal(count("Notlar"), 1);
		const pv = await e.engine.previewNotionPath(["10 Courses", "Kubernetes", "Yeni"]);
		assert.deepEqual(pv.parts.map((x) => !!x.id), [true, true, false]);
		assertNoBadRequests(e);
	});

	await t("pull into a typed vault folder: folders created, sub pages nest, second run unchanged", async () => {
		const e = env();
		const top = e.server.userCreatePage(e.root, "Mövzu", "Əsas **mətn**");
		e.server.userCreatePage(top, "Alt", "Alt mətn");
		const r = await e.engine.pullMany([top], { recursive: true, folder: "Kurslar/2026/Yeni" });
		noErrors(r); assertNoBadRequests(e);
		assert.match(body(e, "Kurslar/2026/Yeni/Mövzu/Mövzu.md"), /Əsas \*\*mətn\*\*/, [...e.vault.files.keys()].join(" | "));
		assert.equal(body(e, "Kurslar/2026/Yeni/Mövzu/Alt.md"), "Alt mətn");
		const r2 = await e.engine.syncMany(["Kurslar/2026/Yeni/Mövzu/Mövzu.md", "Kurslar/2026/Yeni/Mövzu/Alt.md"]);
		assert.equal(statuses(r2), "unchanged,unchanged", JSON.stringify(r2));
		e.server.log = [];
		e.vault.files.set("Kurslar/2026/Yeni/Mövzu/Alt.md", "Alt mətn\n\nYerli əlavə");
		const r3 = await e.engine.syncMany(["Kurslar/2026/Yeni/Mövzu/Alt.md"]);
		noErrors(r3); assertNoBadRequests(e);
		assert.match(e.server.keyMarkdown(idOf(e, "Kurslar/2026/Yeni/Mövzu/Alt.md")), /Yerli əlavə/);
	});

	console.log(`\n${pass} passed, ${fail} failed`);
})();
