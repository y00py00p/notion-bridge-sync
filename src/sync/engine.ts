// The sync engine: push (Obsidian → Notion), pull (Notion → Obsidian), bulk
// operations and conflict detection. It talks to Obsidian and Notion only
// through small interfaces, so it runs the same on desktop, mobile and in tests.

import type { Block } from "../core/ast";
import { lcsPairs, looseKey, notionKey, obsidianKey } from "../core/align";
import { inlinePlainText } from "../core/inline";
import { parseBlocks } from "../core/parser";
import { AssetKind, convertBlocksToNotion, ToNotionCtx } from "../core/to-notion";
import { AssetRef, collectAssets, convertBlocks, ToObsidianCtx } from "../core/to-obsidian";
import { extractNotionId, hash, normalizeNewlines, notionPageUrl, safeFileName, stableUrl, toText } from "../core/util";
import { ContentUpdate, extFromMime, MIME, NotionApi, NotionBlock, NotionError, NotionPage, pageTitle, titlePropName } from "../notion/api";
import { propsToFrontmatter, stableStringify, syncedProps, valueToProp } from "./properties";
import { LinkStore } from "./links";
import { PageState, Segment, SyncState } from "./state";

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

export interface VaultPort {
	read(path: string): Promise<string>;
	write(path: string, data: string): Promise<void>;
	exists(path: string): Promise<boolean>;
	rename(from: string, to: string): Promise<void>;
	listMarkdown(): string[];
	frontmatter(path: string): Record<string, unknown> | null;
	updateFrontmatter(path: string, fn: (fm: Record<string, unknown>) => void): Promise<void>;
	resolveLinkpath(link: string, sourcePath: string): string | null;
	readBinary(path: string): Promise<ArrayBuffer>;
	writeBinary(path: string, data: ArrayBuffer): Promise<void>;
	attachmentPathFor(fileName: string, notePath: string): Promise<string>;
	embedFor(targetPath: string, notePath: string, caption?: string): string;
	linkFor(targetPath: string, notePath: string, alias?: string): string;
	backup(path: string, content: string, reason: string): Promise<void>;
	/** File times in ms (creation, last modification). */
	stat(path: string): { ctime: number; mtime: number } | null;
	/** Is the note open in an editor right now? */
	isOpen?(path: string): boolean;
}

export type ConflictChoice = "local" | "remote" | "merge" | "link" | "skip";

/** Where a note that is not in Notion yet should go. */
export type TargetChoice =
	| { kind: "auto" }
	| { kind: "under"; pageId: string; remember?: boolean }
	/** A Notion path typed by the user ("Projects/Homelab/Runbooks"); missing pages are created. */
	| { kind: "path"; segments: string[]; remember?: boolean }
	| { kind: "link"; pageId: string }
	| { kind: "cancel" };

export type RegionChoice = "local" | "remote" | "both";

/** What a typed Notion path resolves to (for the live preview). */
export interface NotionPathPreview {
	/** Title of the page that new top-level segments go under (root / fallback page); null when the first segment is a top-level page. */
	base: string | null;
	parts: { title: string; id: string | null }[];
}

/** "a/b/c", "a › b › c" → ["a", "b", "c"]. */
export function splitNotionPath(text: string): string[] {
	return text
		.split(/\s*(?:\/|›)\s*/)
		.map((x) => x.trim())
		.filter(Boolean);
}

export interface ConflictRegion {
	local: string;
	remote: string;
}

export interface ConflictInfo {
	path: string;
	title: string;
	kind: "both-changed" | "first-link" | "remote-newer" | "local-newer";
	local: string;
	remote: string;
	/** True when a block-level merge is possible (a common base exists). */
	canMerge?: boolean;
}

export interface EngineUI {
	resolveConflict(info: ConflictInfo): Promise<ConflictChoice>;
	log(message: string): void;
	/** Ask where a note that is not in Notion yet should be created. */
	chooseTarget?(info: { path: string; title: string; autoLabel: string }): Promise<TargetChoice>;
	/** Ask how to resolve blocks that changed differently on both sides. */
	resolveRegions?(path: string, regions: ConflictRegion[]): Promise<RegionChoice[] | null>;
}

export interface EngineSettings {
	idKey: string;
	urlKey: string;
	rootMode: "page" | "workspace";
	rootPageId: string;
	fallbackParentId: string;
	pullFolder: string;
	excludeFolders: string[];
	downloadAssets: boolean;
	renameOnPull: boolean;
	syncProperties: boolean;
	folderNotes: boolean;
	/** Show Notion sub-page blocks as [[links]] in pulled notes. */
	subpageLinks: boolean;
	/** Also write notion-id / notion-url into the note's properties. */
	linkInFrontmatter: boolean;
	/** New notes: ask each time, mirror the folder structure, or always use one page. */
	newNoteTarget: "ask" | "auto" | "fixed";
	newNoteParentId: string;
	/** Explicitly selected data sources included in automatic pull. */
	dataSourceIds?: string[];
	/** Dedicated vault folder for imported rows from selected data sources. */
	dataSourceFolder?: string;
	dataSourceFolders?: Record<string, string>;
}

export type ResultStatus = "pushed" | "created" | "pulled" | "merged" | "unchanged" | "linked" | "skipped" | "conflict" | "error";

export interface SyncResult {
	status: ResultStatus;
	path?: string;
	pageId?: string;
	message?: string;
}

export interface BulkOptions {
	/** Decision used for every conflict in this run (otherwise ask each time). */
	conflictPolicy?: ConflictChoice | "ask";
	onProgress?: (done: number, total: number, label: string) => void;
	isCancelled?: () => boolean;
	force?: boolean;
	/** Target for notes that are not in Notion yet (bulk push). */
	target?: TargetChoice;
}

interface AssetUpload {
	token: string;
	path: string;
	caption: string;
	kind: AssetKind;
}

interface RunCtx {
	index: Map<string, string>;
	pages: Map<string, NotionPage>;
	childTitles: Map<string, Map<string, string>>;
	topLevel: Map<string, string> | null;
	dsTitles: Map<string, { title: string; parentId: string | null; parentType: string }>;
	policy: ConflictChoice | "ask";
	force: boolean;
	bulk: boolean;
	target?: TargetChoice;
	/** Unattended run: never ask; merge when possible, otherwise leave for the user. */
	auto?: boolean;
	conflicts?: string[];
}

const RX_ASSET_TOKEN = /NBASSET(\d+)X([a-z0-9]+)/;
/** Notion's last_edited_time has minute precision; allow one more minute of clock skew. */
const EDIT_TIME_SLACK = 120_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function splitFrontmatter(content: string): { fm: string; body: string } {
	const text = normalizeNewlines(content);
	if (!text.startsWith("---\n")) return { fm: "", body: text };
	const end = text.indexOf("\n---", 4);
	if (end < 0) return { fm: "", body: text };
	let after = end + 4;
	while (text[after] === "-") after++;
	if (text[after] === "\n") after++;
	return { fm: text.slice(0, after), body: text.slice(after) };
}

export function normBody(body: string): string {
	return normalizeNewlines(body).replace(/[ \t]+$/gm, "").replace(/^\n+/, "").replace(/\n+$/, "");
}

function normNotion(md: string): string {
	return notionKey(md);
}

function basename(path: string): string {
	return path.split("/").pop()!.replace(/\.md$/i, "");
}

function dirname(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}

function joinPath(...parts: string[]): string {
	return parts.filter((p) => p !== "" && p !== undefined).join("/").replace(/\/+/g, "/");
}

function isFolderNote(path: string): boolean {
	const dir = dirname(path);
	return !!dir && basename(dir) === basename(path);
}

function isNotionHosted(url: string): boolean {
	return /amazonaws\.com|notion-static|file\.notion\.so|notionusercontent|notion\.so\/image|notion\.so\/signed|secure\.notion-static/i.test(url);
}

function randToken(): string {
	return Math.random().toString(36).slice(2, 8);
}

export interface OverviewLinked {
	path: string;
	pageId: string;
	title: string;
	/** null = unknown (no sync state on this device yet) */
	local: boolean | null;
	remote: boolean | null;
	missing: boolean;
}

export interface Overview {
	localOnly: string[];
	notionOnly: NotionPage[];
	linked: OverviewLinked[];
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export class SyncEngine {
	constructor(
		private api: NotionApi,
		private vault: VaultPort,
		private state: SyncState,
		private settings: EngineSettings,
		private ui: EngineUI,
		private links: LinkStore,
	) {}

	updateSettings(s: EngineSettings): void {
		this.settings = s;
	}

	// ----------------------------------------------------------------- index

	/** pageId → note path (link store, plus links older versions wrote into front matter). */
	buildIndex(): Map<string, string> {
		const map = new Map<string, string>(this.links.entries());
		for (const path of this.vault.listMarkdown()) {
			if (this.links.idForPath(path)) continue;
			const id = this.frontmatterId(path);
			if (id && !map.has(id)) map.set(id, path);
		}
		return map;
	}

	idOf(path: string): string | null {
		return this.links.idForPath(path) ?? this.frontmatterId(path);
	}

	private frontmatterId(path: string): string | null {
		const fm = this.vault.frontmatter(path);
		if (!fm) return null;
		return extractNotionId(toText(fm[this.settings.idKey] ?? fm[this.settings.urlKey]));
	}

	/** Copy links from front matter into the link store (and drop the properties unless wanted). */
	async migrateFrontmatterLinks(): Promise<number> {
		let n = 0;
		for (const path of this.vault.listMarkdown()) {
			const id = this.frontmatterId(path);
			if (!id) continue;
			if (!this.links.pathForId(id)) this.links.set(id, path);
			if (!this.settings.linkInFrontmatter) {
				await this.vault.updateFrontmatter(path, (f) => {
					delete f[this.settings.idKey];
					if (this.settings.urlKey) delete f[this.settings.urlKey];
				});
			}
			n++;
		}
		return n;
	}

	newRun(opts: BulkOptions = {}): RunCtx {
		return {
			index: this.buildIndex(),
			pages: new Map(),
			childTitles: new Map(),
			topLevel: null,
			dsTitles: new Map(),
			policy: opts.conflictPolicy ?? "ask",
			force: !!opts.force,
			bulk: false,
			target: opts.target,
		};
	}

	private async page(run: RunCtx, id: string, fresh = false): Promise<NotionPage> {
		if (!fresh && run.pages.has(id)) return run.pages.get(id)!;
		const p = await this.api.getPage(id);
		run.pages.set(id, p);
		return p;
	}

	private async decide(run: RunCtx, info: ConflictInfo): Promise<ConflictChoice> {
		if (run.auto) {
			if (info.kind === "first-link") return "link";
			if (info.canMerge) return "merge";
			run.conflicts?.push(info.path);
			return "skip";
		}
		if (run.policy !== "ask" && !(run.policy === "merge" && !info.canMerge)) return run.policy;
		const c = await this.ui.resolveConflict({ ...info, remote: await this.remoteAsObsidian(info, run) });
		return c === "merge" && !info.canMerge ? "skip" : c;
	}

	/** The Notion side of a conflict in Obsidian syntax, so both sides read alike. */
	private async remoteAsObsidian(info: ConflictInfo, run: RunCtx): Promise<string> {
		try {
			return (await this.planPull(info.remote, info.path, null, info.local, run, false)).body;
		} catch {
			return info.remote;
		}
	}

	/**
	 * Could the page have changed since the last sync? Notion rounds
	 * last_edited_time down to the minute, so an edit made in the same minute as
	 * the last sync leaves it unchanged. An equal time is only trusted once the
	 * last sync happened well after that minute (with some clock skew allowed).
	 */
	private remoteMaybeChanged(page: NotionPage, st: PageState): boolean {
		if (page.last_edited_time !== st.notionEdited) return true;
		const t = Date.parse(st.notionEdited);
		return isNaN(t) || st.syncedAt < t + EDIT_TIME_SLACK;
	}

	// ------------------------------------------------------------ status

	async status(path: string): Promise<"unlinked" | "synced" | "local" | "remote" | "both" | "missing"> {
		const id = this.idOf(path);
		if (!id) return "unlinked";
		const st = await this.state.page(id);
		if (!st) return "both";
		const { body } = splitFrontmatter(await this.vault.read(path));
		const localChanged = hash(normBody(body)) !== st.obsHash;
		let page: NotionPage;
		try {
			page = await this.api.getPage(id);
		} catch (e) {
			if (e instanceof NotionError && e.status === 404) return "missing";
			throw e;
		}
		if (page.in_trash || page.archived) return "missing";
		let remoteChanged = false;
		if (this.remoteMaybeChanged(page, st)) {
			const md = await this.api.getMarkdown(id);
			remoteChanged = hash(normNotion(md.markdown)) !== st.notionHash;
		}
		return localChanged && remoteChanged ? "both" : localChanged ? "local" : remoteChanged ? "remote" : "synced";
	}

	// ------------------------------------------------------------ sync (auto)

	async sync(path: string, run = this.newRun()): Promise<SyncResult> {
		const id = this.idOf(path);
		if (!id) return this.push(path, run);
		const st = await this.state.page(id);
		const content = await this.vault.read(path);
		const { body } = splitFrontmatter(content);
		const localChanged = !st || hash(normBody(body)) !== st.obsHash;
		let page: NotionPage;
		try {
			page = await this.page(run, id, true);
		} catch (e) {
			if (e instanceof NotionError && (e.status === 404 || e.status === 400)) return this.push(path, run);
			throw e;
		}
		if (page.in_trash || page.archived) return this.push(path, run);
		let remoteChanged = !st;
		if (st && this.remoteMaybeChanged(page, st)) {
			const md = await this.api.getMarkdown(id);
			remoteChanged = hash(normNotion(md.markdown)) !== st.notionHash;
			// Only metadata changed (comments, properties…): remember the new time.
			if (!remoteChanged) await this.state.savePage({ ...st, notionEdited: page.last_edited_time, syncedAt: Date.now() });
		}
		if (st && !localChanged && !remoteChanged) {
			// Only a rename: the note was renamed → rename the page; the page was renamed → rename the note.
			if (this.renamedLocally(st, path)) return this.push(path, run);
			if (this.renamedInNotion(st, page)) return this.pull(id, run, { path });
			if (st.path !== path) await this.state.savePage({ ...st, path });
			return { status: "unchanged", path, pageId: id };
		}
		if (st && this.renamedInNotion(st, page) && !this.renamedLocally(st, path)) path = await this.renameNoteLike(path, page);
		if (localChanged && !remoteChanged) return this.push(path, run);
		if (remoteChanged && !localChanged) return this.pull(id, run, { path });
		return this.push(path, run); // push() asks how to resolve the conflict
	}

	// ------------------------------------------------------------ push

	async push(path: string, run = this.newRun()): Promise<SyncResult> {
		try {
			return await this.pushInner(path, run);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.ui.log(`✗ ${path}: ${msg}`);
			return { status: "error", path, message: msg };
		}
	}

	private async pushInner(path: string, run: RunCtx): Promise<SyncResult> {
		const content = await this.vault.read(path);
		const { body } = splitFrontmatter(content);
		const fm = this.vault.frontmatter(path) ?? {};
		const bodyHash = hash(normBody(body));
		let id = this.idOf(path);
		let st = id ? await this.state.page(id) : null;
		const title = this.titleFor(path);

		let page: NotionPage | null = null;
		if (id) {
			try {
				page = await this.page(run, id, true);
				if (page.in_trash || page.archived) page = null;
			} catch (e) {
				if (!(e instanceof NotionError && (e.status === 404 || e.status === 400))) throw e;
			}
			if (!page) {
				this.ui.log(`Page for ${path} no longer exists in Notion – creating a new one.`);
				if (id) await this.state.removePage(id);
				id = null;
				st = null;
			}
		}

		let firstLink = false;
		if (!page) {
			const target = await this.targetFor(path, title, run);
			if (target.kind === "cancel") return { status: "skipped", path, message: "Cancelled" };
			if (target.kind === "link") {
				// Push into an existing page chosen by the user.
				id = extractNotionId(target.pageId)!;
				page = await this.page(run, id, true);
				st = null;
				firstLink = true;
			} else {
				const parent =
					target.kind === "under"
						? { page_id: extractNotionId(target.pageId)! }
						: target.kind === "path"
							? { page_id: await this.ensureNotionPath(target.segments, run) }
							: await this.parentForNote(path, run);
				if ((target.kind === "under" || target.kind === "path") && target.remember) this.links.setFolder(this.noteFolder(path), parent.page_id!);
				// An existing page with the same title under that parent is reused (no duplicates).
				const existing = await this.findChildByTitle(run, parent, title);
				if (existing && !this.isLinkedElsewhere(existing, path)) {
					page = await this.page(run, existing, true);
					id = existing;
					firstLink = true;
				} else {
					return this.createPage(path, body, bodyHash, title, parent, run);
				}
			}
		}
		const pageId = id!;
		const md = await this.api.getMarkdown(pageId);
		if (md.truncated && !run.force) {
			return { status: "skipped", path, pageId, message: "This Notion page is too large to read completely through the API; skipped to protect it." };
		}
		if (md.unknown_block_ids?.length) this.ui.log(`${path}: ${md.unknown_block_ids.length} Notion block(s) are not readable by the integration; they are left untouched.`);
		const notionNorm = normNotion(md.markdown);
		const nHash = hash(notionNorm);
		const localChanged = !st || st.obsHash !== bodyHash;
		const remoteChanged = !st || st.notionHash !== nHash;
		const propsHash = this.propsHash(fm, page);
		const propsChanged = this.settings.syncProperties && !!st && (st.propsHash ?? "") !== propsHash;

		// The page takes the note's name when the note is new or was renamed in Obsidian
		// (a rename made in Notion is not undone by pushing).
		const renamePage = !titleMatches(pageTitle(page), title) && (!st || firstLink || this.renamedLocally(st, path) || st.title === undefined);
		if (!localChanged && !remoteChanged && !propsChanged && !run.force && !firstLink && !(renamePage && st && this.renamedLocally(st, path))) {
			if (st && st.path !== path) await this.state.savePage({ ...st, path });
			return { status: "unchanged", path, pageId };
		}
		let plan = this.planPush(body, path, st, md.markdown, run);
		const notionEmpty = !parseBlocks(md.markdown, "notion").some(
			(b) => !(b.type === "tag" && (b.name === "page" || b.name === "database" || ((b.name === "empty-block" || b.name === "p") && !b.title))),
		);
		if (!run.force && !notionEmpty && ((st && remoteChanged) || firstLink || !st)) {
			// Notion has content we have not seen (or the note is being linked for the first time).
			const identical = plan.edits.length === 0 && plan.assets.length === 0;
			if (!st && identical) {
				await this.linkNote(path, pageId, page, body, md.markdown, plan.segments, run);
				return { status: "linked", path, pageId, message: "Already identical – linked." };
			}
			const choice = await this.decide(run, {
				path,
				title,
				kind: !st ? "first-link" : localChanged ? "both-changed" : "remote-newer",
				local: body,
				remote: md.markdown,
				canMerge: !!st && localChanged,
			});
			if (choice === "skip") return { status: "skipped", path, pageId, message: "Conflict skipped" };
			if (choice === "remote") {
				this.links.set(pageId, path);
				return this.pull(pageId, { ...run, force: true }, { path, force: true });
			}
			if (choice === "merge" && st) return this.mergeInner(path, pageId, st, body, md.markdown, run);
			if (choice === "link") {
				await this.linkNote(path, pageId, page, body, md.markdown, plan.segments, run);
				return { status: "linked", path, pageId };
			}
			// Fresh plan: the decision may have taken a while.
			plan = this.planPush(body, path, st, md.markdown, run);
		}
		if (!plan.edits.length && !plan.assets.length && !propsChanged && !renamePage) {
			await this.linkNote(path, pageId, page, body, md.markdown, plan.segments, run);
			return { status: "unchanged", path, pageId };
		}
		await this.vault.backup(`notion/${pageId}.md`, md.markdown, "before-push");
		await this.applyEdits(pageId, md.markdown, plan.edits);
		if (plan.assets.length) await this.uploadAssets(pageId, plan.assets);
		await this.pushTitleAndProps(page, renamePage ? title : null, fm, run);
		await this.ensureLinkFrontmatter(path, pageId, page.url);
		const final = await this.api.getMarkdown(pageId);
		const fresh = await this.page(run, pageId, true);
		const segments = this.mapSegments(plan.segments, plan.desired, final.markdown);
		await this.saveState(pageId, path, body, final.markdown, fresh, segments, st?.assets ?? {}, fm);
		run.index.set(pageId, path);
		this.ui.log(`↑ ${path}`);
		return { status: "pushed", path, pageId };
	}

	private async createPage(path: string, body: string, bodyHash: string, title: string, parent: { page_id?: string; data_source_id?: string }, run: RunCtx): Promise<SyncResult> {
		void bodyHash;
		const plan = this.planPush(body, path, null, "", run);
		const markdown = plan.desired.map((d) => d.chunk).join("\n\n");
		const page = await this.api.createPage(parent, title, markdown);
		const pageId = page.id.replace(/-/g, "");
		run.pages.set(pageId, page);
		if (parent.page_id) this.rememberChild(run, parent.page_id, title, pageId);
		if (plan.assets.length) await this.uploadAssets(pageId, plan.assets);
		const fm = this.vault.frontmatter(path) ?? {};
		await this.ensureLinkFrontmatter(path, pageId, page.url);
		const final = await this.api.getMarkdown(pageId);
		const fresh = await this.page(run, pageId, true);
		await this.pushTitleAndProps(fresh, title, fm, run);
		const segments = this.mapSegments(plan.segments, plan.desired, final.markdown);
		const latest = await this.page(run, pageId, true);
		await this.saveState(pageId, path, body, final.markdown, latest, segments, {}, fm);
		run.index.set(pageId, path);
		this.ui.log(`＋ ${path}`);
		return { status: "created", path, pageId };
	}

	/** Where a note that is not in Notion yet should go. */
	private async targetFor(path: string, title: string, run: RunCtx): Promise<TargetChoice> {
		if (run.target) return run.target;
		const mode = this.settings.newNoteTarget;
		const fixed = extractNotionId(this.settings.newNoteParentId);
		if (mode === "fixed" && fixed) return { kind: "under", pageId: fixed };
		if (mode === "ask" && !run.bulk && this.ui.chooseTarget) {
			return this.ui.chooseTarget({ path, title, autoLabel: this.noteFolder(path) });
		}
		return { kind: "auto" };
	}

	/** The vault folder whose Notion page holds this note. */
	noteFolder(path: string): string {
		let folder = dirname(path);
		if (this.settings.folderNotes && isFolderNote(path)) folder = dirname(folder);
		return folder;
	}

	private isLinkedElsewhere(pageId: string, path: string): boolean {
		const p = this.links.pathForId(pageId.replace(/-/g, ""));
		return !!p && p !== path;
	}

	/** Title of the Notion page for a note (folder notes take the folder's name). */
	titleFor(path: string): string {
		return basename(path);
	}

	/** The page that stands for the vault itself (root page mode) – it is a container, not a note. */
	private isVaultRoot(id: string): boolean {
		return this.settings.rootMode === "page" && extractNotionId(this.settings.rootPageId) === id;
	}

	/** Was the note renamed in Obsidian since the last sync? (Moves to another folder are not renames.) */
	private renamedLocally(st: PageState, path: string): boolean {
		return !!st.path && basename(st.path) !== basename(path);
	}

	/** Was the page renamed in Notion since the last sync? */
	private renamedInNotion(st: PageState, page: NotionPage): boolean {
		return st.title !== undefined && pageTitle(page) !== st.title;
	}

	/** Content unchanged but the page was renamed in Notion: rename the note too. */
	private async followNotionRename(st: PageState, page: NotionPage, path: string, run: RunCtx): Promise<SyncResult | null> {
		if (!this.renamedInNotion(st, page)) return null;
		const pageId = page.id.replace(/-/g, "");
		const np = await this.renameNoteLike(path, page);
		await this.state.savePage({ ...st, path: np, title: pageTitle(page), notionEdited: page.last_edited_time, syncedAt: Date.now() });
		run.index.set(pageId, np);
		this.ui.log(`↓ ${path} → ${np}`);
		return { status: "pulled", path: np, pageId, message: "renamed" };
	}

	/** Follow a rename made in Notion (same rules as a pull). */
	private async renameNoteLike(path: string, page: NotionPage): Promise<string> {
		const title = safeFileName(pageTitle(page) || "Untitled");
		if (!this.settings.renameOnPull || isFolderNote(path) || titleMatches(pageTitle(page), basename(path))) return path;
		const target = joinPath(dirname(path), `${title}.md`);
		if (await this.vault.exists(target)) return path;
		await this.vault.rename(path, target);
		this.links.set(page.id.replace(/-/g, ""), target);
		return target;
	}

	private propsHash(fm: Record<string, unknown>, page: NotionPage): string {
		if (!page.parent || !/data_source|database/.test(page.parent.type)) return "";
		return hash(stableStringify(syncedProps(fm, page.properties)));
	}

	private async pushTitleAndProps(page: NotionPage, title: string | null, fm: Record<string, unknown>, run: RunCtx): Promise<void> {
		const patch: Record<string, unknown> = {};
		const props: Record<string, unknown> = {};
		// File names cannot hold some characters (: ? / …) – only rename when the name really differs.
		if (title !== null && !titleMatches(pageTitle(page), title)) {
			props[titlePropName(page)] = { title: [{ type: "text", text: { content: title } }] };
		}
		if (this.settings.syncProperties && /data_source|database/.test(page.parent?.type ?? "")) {
			for (const [name, p] of Object.entries(page.properties)) {
				if (p.type === "title" || !(name in fm)) continue;
				const payload = valueToProp(p.type, fm[name]);
				if (payload) props[name] = payload;
			}
		}
		if (Object.keys(props).length) patch.properties = props;
		const cover = fm.cover ?? fm.banner;
		if (typeof cover === "string" && /^https?:\/\//.test(cover)) {
			const current = page.cover?.external?.url;
			if (current !== cover) patch.cover = { type: "external", external: { url: cover } };
		}
		if (Object.keys(patch).length) {
			try {
				const updated = await this.api.updatePage(page.id, patch);
				run.pages.set(page.id.replace(/-/g, ""), updated);
			} catch (e) {
				this.ui.log(`Could not update title/properties: ${(e as Error).message}`);
			}
		}
	}

	/** Remember that this note belongs to this page (front matter only if the user wants it). */
	private async ensureLinkFrontmatter(path: string, pageId: string, url: string): Promise<void> {
		const want = pageId.replace(/-/g, "");
		this.links.set(want, path);
		const fm = this.vault.frontmatter(path) ?? {};
		const hasKeys = this.settings.idKey in fm || (!!this.settings.urlKey && this.settings.urlKey in fm);
		if (this.settings.linkInFrontmatter) {
			if (extractNotionId(toText(fm[this.settings.idKey])) === want && fm[this.settings.urlKey] === url) return;
			await this.vault.updateFrontmatter(path, (f) => {
				f[this.settings.idKey] = want;
				if (this.settings.urlKey) f[this.settings.urlKey] = url || notionPageUrl(want);
			});
		} else if (hasKeys) {
			await this.vault.updateFrontmatter(path, (f) => {
				delete f[this.settings.idKey];
				if (this.settings.urlKey) delete f[this.settings.urlKey];
			});
		}
	}

	/** Record a link between a note and a page without changing either side. */
	async linkNote(path: string, pageId: string, page: NotionPage, body: string, markdown: string, _segments: { o: string; n: string[] }[], run: RunCtx): Promise<void> {
		const segments = this.baselineSegments(body, markdown, run);
		await this.ensureLinkFrontmatter(path, pageId, page.url);
		const fm = this.vault.frontmatter(path) ?? {};
		const st = await this.state.page(pageId);
		await this.saveState(pageId, path, body, markdown, page, segments, st?.assets ?? {}, fm);
		run.index.set(pageId, path);
		this.ui.log(`⇄ linked ${path}`);
	}

	private async saveState(pageId: string, path: string, body: string, markdown: string, page: NotionPage, segments: Segment[], assets: Record<string, string>, fm: Record<string, unknown>): Promise<void> {
		const st: PageState = {
			pageId,
			path,
			obsHash: hash(normBody(body)),
			notionHash: hash(normNotion(markdown)),
			notionEdited: page.last_edited_time,
			title: pageTitle(page),
			propsHash: this.propsHash(fm, page),
			syncedAt: Date.now(),
			segments,
			assets,
		};
		await this.state.savePage(st);
	}

	/**
	 * Pair the blocks of a note with the chunks of a page that were written
	 * independently (e.g. by an importer), so that linking changes nothing and
	 * later edits only touch the blocks that really changed.
	 */
	baselineSegments(localBody: string, md: string, run: RunCtx): Segment[] {
		const local = localBody.trim() ? parseBlocks(localBody, "obsidian").map((b) => b.raw) : [];
		const chunks = md.trim() ? parseBlocks(md, "notion") : [];
		const kctx = this.notionToObsKeyCtx(run);
		const conv = chunks.map((c) => (this.hiddenSubpage(c) ? "" : convertBlocks([c], kctx)));
		const content = conv.map((x, i) => (x.trim() ? i : -1)).filter((i) => i >= 0);
		const pairOf = new Map<number, number>(); // local index → chunk index
		const fingerprint = (x: string) => x.replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, "⟨m⟩").toLowerCase().replace(/[^\p{L}\p{N}⟨⟩]+/gu, "");
		const matchGaps = (keyL: (s: string) => string, keyC: (s: string) => string, positional = false) => {
			const usedC = new Set(pairOf.values());
			const freeL = local.map((_, i) => i).filter((i) => !pairOf.has(i));
			const freeC = content.filter((k) => !usedC.has(k));
			// Work gap by gap between already paired anchors.
			const anchors = [...pairOf.entries()].sort((a, b) => a[0] - b[0]);
			const bounds = [[-1, -1], ...anchors, [local.length, chunks.length]];
			for (let g = 0; g + 1 < bounds.length; g++) {
				const [l0, c0] = bounds[g], [l1, c1] = bounds[g + 1];
				const gl = freeL.filter((i) => i > l0 && i < l1);
				const gc = freeC.filter((k) => k > c0 && k < c1);
				if (!gl.length || !gc.length) continue;
				if (positional) {
					if (gl.length === gc.length) gl.forEach((i, x) => pairOf.set(i, gc[x]));
					continue;
				}
				const a = gl.map((i) => keyL(local[i]));
				const b = gc.map((k) => keyC(conv[k]));
				for (const [x, y] of lcsPairs(a, b)) if (a[x]) pairOf.set(gl[x], gc[y]);
			}
		};
		matchGaps(looseKey, looseKey);
		matchGaps(fingerprint, fingerprint);
		matchGaps((x) => x, (x) => x, true);
		// Build segments in local order; Notion-only chunks ride along with the previous block.
		const segs: Segment[] = local.map((o) => ({ o, n: [] }));
		const owner = new Map<number, number>();
		for (const [i, k] of pairOf) owner.set(k, i);
		let lastSeg = -1;
		const leading: string[] = [];
		chunks.forEach((c, k) => {
			const i = owner.get(k);
			if (i !== undefined) {
				segs[i].n.push(c.raw);
				lastSeg = i;
			} else if (lastSeg >= 0) segs[lastSeg].n.push(c.raw);
			else leading.push(c.raw);
		});
		if (leading.length) {
			const first = segs.findIndex((x) => x.n.length);
			if (first >= 0) segs[first].n.unshift(...leading);
			else if (segs.length) segs[0].n.push(...leading);
			else segs.push({ o: "", n: leading });
		}
		return segs;
	}

	// ------------------------------------------------------------ push planning

	private obsToNotionCtx(path: string, run: RunCtx, assets: AssetUpload[]): ToNotionCtx {
		return {
			resolveWikilink: (target, alias, sub) => {
				if (!target) return { url: null, label: alias || sub || "" };
				const dest = this.vault.resolveLinkpath(target, path);
				const label = alias || (sub ? `${basename(target)} › ${sub}` : basename(target));
				if (!dest) return { url: null, label };
				const id = this.idOf(dest) ?? [...run.index.entries()].find(([, p]) => p === dest)?.[0];
				return { url: id ? notionPageUrl(id) : null, label };
			},
			registerAsset: (target, caption, kind) => {
				const dest = this.vault.resolveLinkpath(target, path);
				if (!dest) return null;
				const token = `NBASSET${assets.length}X${randToken()}`;
				assets.push({ token, path: dest, caption, kind });
				return token;
			},
			inlineEmbed: (target, alias) => alias || basename(target),
		};
	}

	private notionToObsKeyCtx(run: RunCtx): ToObsidianCtx {
		return {
			resolveMention: (url, label) => {
				const id = extractNotionId(url);
				const p = id ? run.index.get(id) : undefined;
				if (p) return `[[${basename(p)}]]`;
				return label ? `[[${label}]]` : url;
			},
			resolveAsset: () => "![[⟨media⟩]]",
			resolvePage: (_url, title) => `[[${title}]]`,
		};
	}

	/**
	 * Decide what the Notion page should contain for each Obsidian block:
	 *  1. unchanged since the last sync → reuse Notion's own chunks (lossless),
	 *  2. same content as a current Notion block → keep that block,
	 *  3. otherwise convert.
	 */
	planPush(body: string, path: string, st: PageState | null, currentMd: string, run: RunCtx) {
		const blocks = parseBlocks(body, "obsidian");
		const sources = blocks.map((b) => b.raw);
		const current = currentMd.trim() ? parseBlocks(currentMd, "notion").map((b) => b.raw) : [];
		const chosen: (string[] | null)[] = blocks.map(() => null);

		// Tier 1 – shadow segments from the last sync.
		if (st?.segments?.length) {
			const oldKeys = st.segments.map((s) => obsidianKey(s.o));
			const newKeys = sources.map(obsidianKey);
			for (const [i, j] of lcsPairs(newKeys, oldKeys)) {
				if (st.segments[j].n.length) chosen[i] = st.segments[j].n;
			}
		}
		// Tier 2 – semantically identical current Notion blocks.
		if (current.length) {
			const kctx = this.notionToObsKeyCtx(run);
			const used = new Set<string>(chosen.filter(Boolean).flatMap((n) => (n as string[]).map(notionKey)));
			const freeIdx = current.map((_, k) => k).filter((k) => !used.has(notionKey(current[k])));
			const freeKeys = freeIdx.map((k) => looseKey(convertBlocks(parseBlocks(current[k], "notion"), kctx)));
			const openIdx = chosen.map((c, i) => (c ? -1 : i)).filter((i) => i >= 0);
			const openKeys = openIdx.map((i) => looseKey(sources[i]));
			for (const [a, b] of lcsPairs(openKeys, freeKeys)) {
				if (!openKeys[a]) continue;
				chosen[openIdx[a]] = [current[freeIdx[b]]];
			}
		}
		// Tier 3 – convert the rest.
		const assets: AssetUpload[] = [];
		const ctx = this.obsToNotionCtx(path, run, assets);
		const desired: { chunk: string; seg: number }[] = [];
		const segments: { o: string; n: string[] }[] = [];
		blocks.forEach((b, i) => {
			let chunks: string[];
			if (chosen[i]) chunks = chosen[i]!;
			else {
				const conv = convertBlocksToNotion([b], ctx);
				chunks = conv ? parseBlocks(conv, "notion").map((x) => x.raw) : [];
			}
			segments.push({ o: b.raw, n: chunks });
			for (const c of chunks) desired.push({ chunk: c, seg: i });
		});
		const edits = this.diffEdits(currentMd, current, desired.map((d) => d.chunk));
		return { segments, desired, assets, edits };
	}

	/**
	 * Turn a chunk-level diff into exact-match search/replace edits for the markdown API.
	 * Edits never overlap, each old_str is unique in the original page AND stays unique
	 * while the edits are applied one after another, so Notion can apply them in a
	 * single request either way.
	 */
	diffEdits(md: string, current: string[], desired: string[]): ContentUpdate[] {
		if (!current.length) {
			return desired.length ? [{ old_str: "\u0000REPLACE_ALL\u0000", new_str: desired.join("\n\n") }] : [];
		}
		const ck = current.map(notionKey);
		const dk = desired.map(notionKey);
		const pairs = lcsPairs(dk, ck);
		const offsets: [number, number][] = [];
		let pos = 0;
		for (const c of current) {
			const at = md.indexOf(c, pos);
			const st = at >= 0 ? at : pos;
			offsets.push([st, st + c.length]);
			pos = st + c.length;
		}
		// Hunks between matched anchors: current[a,b) → desired[c,d).
		type Hunk = { a: number; b: number; ins: string[] };
		const hunks: Hunk[] = [];
		let pi = -1, pj = -1;
		for (const [dI, cI] of [...pairs, [desired.length, current.length] as [number, number]]) {
			if (dI - pi > 1 || cI - pj > 1) hunks.push({ a: pj + 1, b: cI, ins: desired.slice(pi + 1, dI) });
			pi = dI;
			pj = cI;
		}
		if (!hunks.length) return [];
		// Never delete child pages / databases (Notion refuses without allow_deleting_content).
		const protectedChunk = (x: string) => /^\s*<(page|database)\b/.test(x);
		// Blocks that Notion might not be able to re-create from markdown: keep them out of edits.
		const fragile = (k: number) => k < 0 || k >= current.length || /^\s*<(unknown|page|database|synced-block|synced-block-reference|meeting-notes|custom-block|tabs|table-of-contents|folder|external_object_instance)\b/.test(current[k]);
		for (const h of hunks) {
			for (const k of current.slice(h.a, h.b)) {
				if (protectedChunk(k) && !h.ins.some((x) => notionKey(x) === notionKey(k))) h.ins.push(k);
			}
		}

		// Build the desired full text, remembering where each original chunk ends up.
		const desStart: number[] = Array.from({ length: current.length }, () => -1);
		const desEnd: number[] = Array.from({ length: current.length }, () => -1);
		const hunkAt = new Map<number, Hunk>();
		for (const h of hunks) hunkAt.set(h.a, h);
		let out = "";
		let prevOrig: number | null = null;
		let lastEnd = 0;
		let emittedAny = false;
		let pendingStart: number[] = [];
		const emit = (text: string, origIdx: number | null): number => {
			if (emittedAny) out += prevOrig !== null && origIdx !== null && origIdx === prevOrig + 1 ? md.slice(offsets[prevOrig][1], offsets[origIdx][0]) : "\n\n";
			const start = out.length;
			out += text;
			emittedAny = true;
			prevOrig = origIdx;
			lastEnd = out.length;
			for (const k of pendingStart) desStart[k] = start;
			pendingStart = [];
			return start;
		};
		const insertBefore = new Map<number, number>(); // chunk index → start of text inserted before it
		const done = new Set<Hunk>();
		let i = 0;
		while (i <= current.length) {
			const h = hunkAt.get(i);
			if (h && !done.has(h)) {
				done.add(h);
				if (h.ins.length) {
					const st = emit(h.ins.join("\n\n"), null);
					for (let k = h.a; k < h.b; k++) {
						desStart[k] = st;
						desEnd[k] = out.length;
					}
					if (h.a === h.b) {
						if (h.a > 0 && (!fragile(h.a - 1) || fragile(h.a))) desEnd[h.a - 1] = out.length;
						else insertBefore.set(h.a, st);
					}
				} else {
					for (let k = h.a; k < h.b; k++) {
						desEnd[k] = lastEnd;
						pendingStart.push(k);
					}
				}
				i = h.b;
				continue;
			}
			if (i >= current.length) break;
			const st = emit(current[i], i);
			desStart[i] = insertBefore.has(i) ? insertBefore.get(i)! : st;
			desEnd[i] = out.length;
			i++;
		}
		for (const k of pendingStart) desStart[k] = out.length;
		const desiredText = out;

		// Chunk ranges for every hunk, grown until the old text is unique.
		const countIn = (hay: string, needle: string) => {
			let n = 0, i = 0;
			while (needle && (i = hay.indexOf(needle, i)) >= 0) {
				if (++n > 1) break;
				i += 1;
			}
			return n;
		};
		type Range = { s: number; e: number };
		const ranges: Range[] = hunks.map((h) => {
			if (h.a < h.b) {
				let s0 = h.a, e0 = h.b - 1;
				if (!h.ins.length) {
					if (h.b < current.length) e0 = h.b;
					else if (h.a > 0) s0 = h.a - 1;
				}
				return { s: s0, e: e0 };
			}
			if (h.a > 0 && (!fragile(h.a - 1) || fragile(h.a))) return { s: h.a - 1, e: h.a - 1 };
			return { s: h.a, e: h.a };
		});
		const oldOf = (r: Range) => md.slice(offsets[r.s][0], offsets[r.e][1]);
		const newOf = (r: Range) => desiredText.slice(desStart[r.s], desEnd[r.e]);
		for (const r of ranges) {
			while (countIn(md, oldOf(r)) !== 1 && (r.s > 0 || r.e < current.length - 1)) {
				// Grow towards the side whose neighbour is safe to rewrite.
				const canBack = r.s > 0, canFwd = r.e < current.length - 1;
				if (canBack && (!fragile(r.s - 1) || !canFwd || fragile(r.e + 1))) r.s--;
				else r.e++;
			}
		}
		// Merge overlapping ranges, then make sure sequential application stays unambiguous.
		const merge = (list: Range[]): Range[] => {
			const sorted = [...list].sort((x, y) => x.s - y.s);
			const res: Range[] = [];
			for (const r of sorted) {
				const last = res[res.length - 1];
				if (last && r.s <= last.e) last.e = Math.max(last.e, r.e);
				else res.push({ ...r });
			}
			return res;
		};
		let list = merge(ranges);
		for (let guard = 0; guard < 200; guard++) {
			// Apply from the end of the document to the start.
			let text = md;
			let bad = -1;
			for (let k = list.length - 1; k >= 0; k--) {
				const o = oldOf(list[k]);
				if (countIn(text, o) !== 1) {
					bad = k;
					break;
				}
				const at = text.indexOf(o);
				text = text.slice(0, at) + newOf(list[k]) + text.slice(at + o.length);
			}
			if (bad < 0) break;
			// Merge the ambiguous edit with its right neighbour (or left at the end).
			if (bad < list.length - 1) list[bad].e = list[bad + 1].e;
			else if (bad > 0) list[bad].s = list[bad - 1].s;
			else {
				list = [{ s: 0, e: current.length - 1 }];
				continue;
			}
			list = merge(list);
		}
		const edits: ContentUpdate[] = [];
		for (let k = list.length - 1; k >= 0; k--) {
			const o = oldOf(list[k]);
			const n = newOf(list[k]);
			if (o && o !== n) edits.push({ old_str: o, new_str: n });
		}
		return edits;
	}

	private async applyEdits(pageId: string, md: string, edits: ContentUpdate[]): Promise<void> {
		if (!edits.length) return;
		if (edits.length === 1 && edits[0].old_str === "\u0000REPLACE_ALL\u0000") {
			await this.api.replaceMarkdown(pageId, edits[0].new_str);
			return;
		}
		// Batches of edits (applied in order by Notion). Fall back to one by one on mismatch.
		const batches: ContentUpdate[][] = [];
		let cur: ContentUpdate[] = [];
		let size = 0;
		for (const e of edits) {
			const s = e.old_str.length + e.new_str.length;
			if (cur.length && (cur.length >= 50 || size + s > 400_000)) {
				batches.push(cur);
				cur = [];
				size = 0;
			}
			cur.push(e);
			size += s;
		}
		if (cur.length) batches.push(cur);
		for (const batch of batches) {
			let res;
			try {
				res = await this.api.updateMarkdown(pageId, batch);
			} catch (e) {
				if (batch.length === 1) throw e;
				res = null;
			}
			if (!res || res.warnings?.some((w) => w.code === "no_match")) {
				for (const e of batch) {
					const r = await this.api.updateMarkdown(pageId, [e]).catch((err) => {
						this.ui.log(`Edit failed: ${(err as Error).message}`);
						return null;
					});
					if (r?.warnings?.length) this.ui.log(`Notion warning: ${r.warnings.map((w) => w.code).join(", ")}`);
				}
			}
		}
		void md;
	}

	/** Assign the page's final chunks to Obsidian blocks for the next lossless round trip. */
	mapSegments(segments: { o: string; n: string[] }[], desired: { chunk: string; seg: number }[], finalMd: string): Segment[] {
		const final = finalMd.trim() ? parseBlocks(finalMd, "notion").map((b) => b.raw) : [];
		const out: Segment[] = segments.map((s) => ({ o: s.o, n: [] }));
		const pairs = lcsPairs(desired.map((d) => notionKey(d.chunk)), final.map(notionKey));
		let pd = -1, pf = -1;
		const assignGap = (d0: number, d1: number, f0: number, f1: number) => {
			const owners = [...new Set(desired.slice(d0, d1).map((d) => d.seg))];
			const fchunks = final.slice(f0, f1);
			if (!fchunks.length) return;
			if (owners.length === 1) out[owners[0]].n.push(...fchunks);
			else if (owners.length && d1 - d0 === f1 - f0) desired.slice(d0, d1).forEach((d, k) => out[d.seg].n.push(fchunks[k]));
			else if (owners.length) out[owners[0]].n.push(...fchunks);
			else if (d0 > 0) out[desired[d0 - 1].seg].n.push(...fchunks);
		};
		for (const [d, f] of [...pairs, [desired.length, final.length] as [number, number]]) {
			assignGap(pd + 1, d, pf + 1, f);
			if (d < desired.length) out[desired[d].seg].n.push(final[f]);
			pd = d;
			pf = f;
		}
		return out;
	}

	// ------------------------------------------------------------ assets (push)

	private async uploadAssets(pageId: string, assets: AssetUpload[]): Promise<void> {
		const pending = new Map(assets.map((a) => [a.token, a]));
		const queue: string[] = [pageId];
		const seen = new Set<string>();
		while (queue.length && pending.size) {
			const parent = queue.shift()!;
			if (seen.has(parent)) continue;
			seen.add(parent);
			let children: NotionBlock[];
			try {
				children = await this.api.listChildren(parent);
			} catch {
				continue;
			}
			for (const blk of children) {
				const text = blockPlainText(blk);
				const m = RX_ASSET_TOKEN.exec(text);
				const asset = m ? pending.get(m[0]) : undefined;
				if (asset) {
					try {
						const data = await this.vault.readBinary(asset.path);
						const name = asset.path.split("/").pop()!;
						const ext = (name.split(".").pop() ?? "").toLowerCase();
						const uploadId = await this.api.uploadFile(name, MIME[ext] ?? "application/octet-stream", data);
						const blockType = asset.kind;
						const caption = asset.caption ? [{ type: "text", text: { content: asset.caption.slice(0, 2000) } }] : [];
						await this.api.appendAfter(parent, blk.id, [
							{ object: "block", type: blockType, [blockType]: { type: "file_upload", file_upload: { id: uploadId }, caption } },
						]);
						await this.api.deleteBlock(blk.id);
						this.ui.log(`  ⤴ ${name}`);
					} catch (e) {
						this.ui.log(`Could not upload ${asset.path}: ${(e as Error).message}`);
						const name = asset.path.split("/").pop()!;
						await this.api.setParagraphText(blk.id, `📎 ${name}${asset.caption ? ` — ${asset.caption}` : ""}`).catch(() => undefined);
					}
					pending.delete(asset.token);
				} else if (blk.has_children && blk.type !== "child_page" && blk.type !== "child_database") {
					queue.push(blk.id);
				}
			}
		}
		for (const a of pending.values()) this.ui.log(`Placeholder for ${a.path} not found in Notion.`);
	}

	// ------------------------------------------------------------ folders / parents

	private async parentForNote(path: string, run: RunCtx): Promise<{ page_id?: string; data_source_id?: string }> {
		const id = await this.folderPage(this.noteFolder(path), run);
		return { page_id: id };
	}

	/** Notion page that represents a vault folder (created on demand). */
	async folderPage(folder: string, run: RunCtx): Promise<string> {
		if (!folder) {
			if (this.settings.rootMode === "page" && this.settings.rootPageId) return extractNotionId(this.settings.rootPageId)!;
			if (this.settings.fallbackParentId) return extractNotionId(this.settings.fallbackParentId)!;
			throw new Error("Choose a Notion root page in the plugin settings first.");
		}
		// A folder note with a notion-id represents the folder.
		const fnPath = `${folder}/${basename(folder)}.md`;
		if (this.settings.folderNotes && (await this.vault.exists(fnPath))) {
			const id = this.idOf(fnPath);
			if (id) return id;
		}
		const map = this.links.folders();
		if (map[folder]) {
			try {
				const p = await this.page(run, map[folder]);
				if (!p.in_trash && !p.archived) {
					// The folder may have been renamed in Obsidian.
					if (pageTitle(p) !== basename(folder)) {
						const updated = await this.api.updatePage(p.id, { properties: { [titlePropName(p)]: { title: [{ type: "text", text: { content: basename(folder) } }] } } });
						run.pages.set(map[folder], updated);
					}
					return map[folder];
				}
			} catch {
				/* recreate below */
			}
		}
		const title = basename(folder);
		let id: string | null = null;
		const parentFolder = dirname(folder);
		if (!parentFolder && this.settings.rootMode === "workspace") {
			id = await this.findTopLevel(run, title);
			if (!id) {
				const fb = extractNotionId(this.settings.fallbackParentId);
				if (!fb) throw new Error(`No top-level Notion page named "${title}". Create it in Notion or set a fallback parent page.`);
				id = await this.findChildByTitle(run, { page_id: fb }, title);
				if (!id) id = await this.createFolderPage(run, fb, title, folder);
			}
		} else {
			const parentId = await this.folderPage(parentFolder, run);
			id = await this.findChildByTitle(run, { page_id: parentId }, title);
			if (!id) {
				if (this.settings.folderNotes && (await this.vault.exists(fnPath))) {
					const r = await this.push(fnPath, run);
					if (r.pageId) id = r.pageId;
				}
				if (!id) id = await this.createFolderPage(run, parentId, title, folder);
			}
		}
		this.links.setFolder(folder, id);
		return id;
	}

	private async createFolderPage(run: RunCtx, parentId: string, title: string, folder: string): Promise<string> {
		const p = await this.api.createPage({ page_id: parentId }, title, "");
		const id = p.id.replace(/-/g, "");
		run.pages.set(id, p);
		this.rememberChild(run, parentId, title, id);
		this.ui.log(`＋ folder ${folder}`);
		return id;
	}

	/**
	 * Walk a Notion path. The first segment is a top-level page (workspace mode) or a child
	 * of the root page; when it is not a top-level page the path starts under the fallback page.
	 * With create=true missing pages are created, otherwise only looked up.
	 */
	private async walkNotionPath(segments: string[], run: RunCtx, create: boolean): Promise<{ base: string | null; baseId: string; parts: { title: string; id: string | null }[] }> {
		const segs = segments.map((x) => x.trim()).filter(Boolean);
		let parentId: string;
		let base: string | null = null;
		let i = 0;
		const root = extractNotionId(this.settings.rootPageId);
		const fallback = extractNotionId(this.settings.fallbackParentId);
		if (this.settings.rootMode === "page" && root) {
			parentId = root;
			base = await this.titleOf(run, root);
		} else {
			const top = segs.length ? await this.findTopLevel(run, segs[0]) : null;
			if (top) parentId = top;
			else if (fallback) {
				parentId = fallback;
				base = await this.titleOf(run, fallback);
			} else throw new Error("No top-level Notion page with that name, and no fallback parent page is set in the plugin settings.");
		}
		const baseId = parentId;
		const parts: { title: string; id: string | null }[] = [];
		if (!base && segs.length) {
			parts.push({ title: segs[0], id: parentId });
			i = 1;
		}
		let broken = false;
		for (; i < segs.length; i++) {
			let id = broken ? null : await this.findChildByTitle(run, { page_id: parentId }, segs[i]);
			if (!id && create) id = await this.createFolderPage(run, parentId, segs[i], segs.slice(0, i + 1).join("/"));
			parts.push({ title: segs[i], id });
			if (id) parentId = id;
			else broken = true;
		}
		return { base, baseId, parts };
	}

	/** Live preview of a typed Notion path: which pages exist and which would be created. */
	async previewNotionPath(segments: string[], run = this.newRun()): Promise<NotionPathPreview> {
		const r = await this.walkNotionPath(segments, run, false);
		return { base: r.base, parts: r.parts };
	}

	/** Find or create every page of a Notion path; returns the deepest page. */
	async ensureNotionPath(segments: string[], run = this.newRun()): Promise<string> {
		const r = await this.walkNotionPath(segments, run, true);
		const last = r.parts[r.parts.length - 1];
		return last?.id ?? r.baseId;
	}

	/** Existing page titles that could complete the last segment of a typed path. */
	async suggestNotionPath(segments: string[], partial: string, run = this.newRun()): Promise<string[]> {
		const q = partial.trim().toLowerCase();
		const out: string[] = [];
		const add = (title: string) => {
			if (title && (!q || title.toLowerCase().includes(q)) && !out.includes(title)) out.push(title);
		};
		const page = this.settings.rootMode === "page" && !!extractNotionId(this.settings.rootPageId);
		let parentId: string | null = null;
		if (segments.length || page) {
			const r = await this.walkNotionPath(segments, run, false);
			const last = r.parts[r.parts.length - 1];
			if (r.parts.some((x) => !x.id)) return [];
			parentId = last?.id ?? r.baseId;
		}
		if (parentId) {
			for (const b of await this.api.listChildren(parentId).catch(() => [])) {
				if (b.type === "child_page") add((b.child_page as { title?: string })?.title ?? "");
			}
		} else {
			const res = await this.api.search(partial.trim(), "page", undefined, 50);
			for (const p of res.results) if (p.parent?.type === "workspace" && !p.in_trash && !p.archived) add(pageTitle(p));
			const fb = extractNotionId(this.settings.fallbackParentId);
			if (fb) for (const b of await this.api.listChildren(fb).catch(() => [])) if (b.type === "child_page") add((b.child_page as { title?: string })?.title ?? "");
		}
		return out.slice(0, 12);
	}

	private async titleOf(run: RunCtx, id: string): Promise<string> {
		try {
			return pageTitle(await this.page(run, id)) || "Untitled";
		} catch {
			return "Notion";
		}
	}

	private rememberChild(run: RunCtx, parentId: string, title: string, id: string): void {
		const key = parentId.replace(/-/g, "");
		const m = run.childTitles.get(key);
		if (m) m.set(title.toLowerCase(), id);
	}

	private async findChildByTitle(run: RunCtx, parent: { page_id?: string; data_source_id?: string }, title: string): Promise<string | null> {
		if (!parent.page_id) return null;
		const key = parent.page_id.replace(/-/g, "");
		let map = run.childTitles.get(key);
		if (!map) {
			map = new Map();
			try {
				for (const b of await this.api.listChildren(key)) {
					if (b.type === "child_page") {
						const t = ((b.child_page as { title?: string })?.title ?? "").toLowerCase();
						if (!map.has(t)) map.set(t, b.id.replace(/-/g, ""));
					}
				}
			} catch {
				/* parent unreadable: treat as no children */
			}
			run.childTitles.set(key, map);
		}
		return map.get(title.toLowerCase()) ?? null;
	}

	private async findTopLevel(run: RunCtx, title: string): Promise<string | null> {
		const key = title.toLowerCase();
		run.topLevel ??= new Map();
		if (run.topLevel.has(key)) return run.topLevel.get(key)!;
		// Search ranks by relevance/recency: in a big workspace the top-level page may be far down the list.
		let cursor: string | undefined;
		for (let n = 0; n < 50; n++) {
			const res = await this.api.search(title, "page", cursor, 100);
			for (const p of res.results) {
				if (p.parent?.type !== "workspace" || p.in_trash || p.archived) continue;
				const t = pageTitle(p).toLowerCase();
				if (!run.topLevel.has(t)) run.topLevel.set(t, p.id.replace(/-/g, ""));
			}
			if (run.topLevel.has(key) || !res.has_more || !res.next_cursor) break;
			cursor = res.next_cursor;
		}
		return run.topLevel.get(key) ?? null;
	}

	// ------------------------------------------------------------ pull

	async pull(pageIdOrUrl: string, run = this.newRun(), opts: { path?: string; folder?: string; force?: boolean; knownHasChildren?: boolean } = {}): Promise<SyncResult> {
		const pageId = extractNotionId(pageIdOrUrl);
		if (!pageId) return { status: "error", message: `Not a Notion page: ${pageIdOrUrl}` };
		try {
			return await this.pullInner(pageId, run, opts);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.ui.log(`✗ ${pageId}: ${msg}`);
			return { status: "error", pageId, message: msg };
		}
	}

	private async pullInner(pageId: string, run: RunCtx, opts: { path?: string; folder?: string; force?: boolean; knownHasChildren?: boolean }): Promise<SyncResult> {
		const page = await this.page(run, pageId, true);
		if (page.in_trash || page.archived) return { status: "skipped", pageId, message: "Page is in Notion's trash" };
		const st = await this.state.page(pageId);
		let path = opts.path ?? run.index.get(pageId) ?? null;
		if (path && !(await this.vault.exists(path))) path = null;

		// Cheap check: nothing changed in Notion since the last sync.
		let existingBody: string | null = null;
		if (path) existingBody = splitFrontmatter(await this.vault.read(path)).body;
		const localChanged = existingBody !== null && (!st || hash(normBody(existingBody)) !== st.obsHash);
		if (st && path && !opts.force && !run.force && !this.remoteMaybeChanged(page, st) && !localChanged) {
			return (await this.followNotionRename(st, page, path, run)) ?? { status: "unchanged", path, pageId };
		}

		const md = await this.api.getMarkdown(pageId);
		if (md.truncated && !opts.force && !run.force) {
			return { status: "skipped", pageId, path: path ?? undefined, message: "This Notion page is too large to read completely through the API; skipped to protect your note." };
		}
		const nHash = hash(normNotion(md.markdown));
		const remoteChanged = !st || st.notionHash !== nHash;
		const title = pageTitle(page) || "Untitled";
		if (st && path && !remoteChanged && !localChanged && !opts.force && !run.force) {
			// Only volatile details changed (e.g. signed file URLs) or just the title.
			const renamed = await this.followNotionRename(st, page, path, run);
			if (renamed) return renamed;
			await this.state.savePage({ ...st, notionEdited: page.last_edited_time, syncedAt: Date.now() });
			return { status: "unchanged", path, pageId };
		}
		const childPages = parseBlocks(md.markdown, "notion").filter((b) => b.type === "tag" && (b.name === "page" || b.name === "database")).length;
		const hasChildren = (opts.knownHasChildren ?? false) || childPages > 0;

		if (!path) {
			const planned = opts.folder !== undefined ? this.pathInFolder(opts.folder, page, hasChildren) : await this.plannedPath(page, run, hasChildren);
			path = await this.freePath(planned, pageId);
			if (await this.vault.exists(path)) existingBody = splitFrontmatter(await this.vault.read(path)).body;
		}

		// Content-free parent pages become plain folders.
		const contentBlocks = parseBlocks(md.markdown, "notion").filter((b) => !(b.type === "tag" && (b.name === "page" || b.name === "database" || b.name === "empty-block")));
		if (hasChildren && !contentBlocks.length && existingBody === null) {
			const folder = this.settings.folderNotes ? dirname(path) : path.replace(/\.md$/, "");
			this.links.setFolder(folder, pageId);
			return { status: "skipped", pageId, path: folder, message: "Folder page (no own content)" };
		}

		if (existingBody !== null && !opts.force && !run.force && normBody(existingBody) !== "") {
			if (!st) {
				// First contact between an existing note and this page.
				const plan = await this.planPull(md.markdown, path, null, existingBody, run, false);
				if (normBody(plan.body) === normBody(existingBody)) {
					await this.linkNote(path, pageId, page, existingBody, md.markdown, plan.segments, run);
					return { status: "linked", path, pageId };
				}
				const choice = await this.decide(run, { path, title, kind: "first-link", local: existingBody, remote: md.markdown });
				if (choice === "skip") return { status: "skipped", path, pageId };
				if (choice === "local") {
					// Push this note into the chosen page.
					this.links.set(pageId, path);
					return this.push(path, { ...run, force: true });
				}
				if (choice === "link") {
					await this.linkNote(path, pageId, page, existingBody, md.markdown, plan.segments, run);
					return { status: "linked", path, pageId };
				}
			} else if (localChanged) {
				const choice = await this.decide(run, {
					path,
					title,
					kind: remoteChanged ? "both-changed" : "local-newer",
					local: existingBody,
					remote: md.markdown,
					canMerge: remoteChanged,
				});
				if (choice === "skip") return { status: "skipped", path, pageId };
				if (choice === "local") return this.push(path, { ...run, force: true });
				if (choice === "merge") return this.mergeInner(path, pageId, st, existingBody, md.markdown, run);
				if (choice === "link") {
					const plan = await this.planPull(md.markdown, path, st, existingBody, run, false);
					await this.linkNote(path, pageId, page, existingBody, md.markdown, plan.segments, run);
					return { status: "linked", path, pageId };
				}
			}
		}

		const plan = await this.planPull(md.markdown, path, st, existingBody ?? "", run, true);
		if (existingBody !== null) await this.vault.backup(path, await this.vault.read(path), "before-pull");

		// Rename when the Notion title changed.
		if (existingBody !== null && this.settings.renameOnPull && !isFolderNote(path) && !titleMatches(title, basename(path))) {
			const target = joinPath(dirname(path), `${safeFileName(title)}.md`);
			if (!(await this.vault.exists(target))) {
				await this.vault.rename(path, target);
				path = target;
			}
		}

		const content = existingBody !== null ? await this.vault.read(path) : "";
		const { fm } = splitFrontmatter(content);
		await this.vault.write(path, `${fm}${plan.body}\n`);
		await this.ensureLinkFrontmatter(path, pageId, page.url);
		// Real data only: database properties and an external cover image.
		const isDbPage = this.settings.syncProperties && /data_source|database/.test(page.parent?.type ?? "");
		const cover = page.cover?.type === "external" ? page.cover.external?.url : undefined;
		if (isDbPage || cover) {
			await this.vault.updateFrontmatter(path, (f) => {
				if (isDbPage) Object.assign(f, propsToFrontmatter(page.properties));
				if (cover) f.cover = cover;
			});
		}
		const fmAfter = this.vault.frontmatter(path) ?? {};
		await this.saveState(pageId, path, plan.body, md.markdown, page, plan.segments, plan.assets, fmAfter);
		run.index.set(pageId, path);
		this.ui.log(`↓ ${path}`);
		return { status: "pulled", path, pageId };
	}

	private obsCtx(path: string, run: RunCtx, assetMap: Map<string, string>): ToObsidianCtx {
		return {
			resolveMention: (url, label) => {
				const id = extractNotionId(url);
				if (id) {
					const p = run.index.get(id);
					if (p) return this.vault.linkFor(p, path, label && label !== basename(p) ? label : undefined);
					if (label) return `[${label}](${notionPageUrl(id)})`;
					return notionPageUrl(id);
				}
				if (/^user:\/\//.test(url)) return `@${label ?? "user"}`;
				return label ? `[${label}](${url})` : url;
			},
			resolveAsset: (ref) => {
				const local = assetMap.get(stableUrl(ref.url));
				const caption = inlinePlainText(ref.caption ?? "");
				if (local) return this.vault.embedFor(local, path, caption || undefined);
				if (ref.kind === "image" || ref.kind === "video" || (!isNotionHosted(ref.url) && ref.kind !== "file")) return `![${caption}](${ref.url})`;
				return `[${caption || ref.url.split("?")[0].split("/").pop()}](${ref.url})`;
			},
			resolvePage: (url, title, kind) => {
				const id = extractNotionId(url);
				const p = id ? run.index.get(id) : undefined;
				if (p) return this.vault.linkFor(p, path, title && title !== basename(p) ? title : undefined);
				if (kind === "database") return `[${title || "Database"}](${url})`;
				return `[[${safeFileName(title || "Untitled")}]]`;
			},
		};
	}

	/** Pull a chosen Notion page into a chosen note (e.g. an empty note). */
	async pullInto(path: string, pageIdOrUrl: string, run = this.newRun()): Promise<SyncResult> {
		const id = extractNotionId(pageIdOrUrl);
		if (!id) return { status: "error", path, message: `Not a Notion page: ${pageIdOrUrl}` };
		const other = this.links.pathForId(id);
		if (other && other !== path) {
			this.ui.log(`${other} is no longer linked; ${path} now belongs to that page.`);
			await this.state.removePage(id);
			this.links.removeId(id);
		}
		const own = this.idOf(path);
		if (own && own !== id) {
			await this.state.removePage(own);
			this.links.removeId(own);
		}
		run.index = this.buildIndex();
		return this.pull(id, run, { path });
	}

	/** Push a note into a chosen existing Notion page. */
	async pushInto(path: string, pageIdOrUrl: string, run = this.newRun()): Promise<SyncResult> {
		const id = extractNotionId(pageIdOrUrl);
		if (!id) return { status: "error", path, message: `Not a Notion page: ${pageIdOrUrl}` };
		return this.push(path, { ...run, target: { kind: "link", pageId: id } });
	}

	/**
	 * Block-level three-way merge: changes made on different blocks on the two
	 * sides are combined; blocks changed differently on both sides are asked about.
	 */
	private async mergeInner(path: string, pageId: string, st: PageState, localBody: string, md: string, run: RunCtx): Promise<SyncResult> {
		const base = st.segments;
		const L = localBody.trim() ? parseBlocks(localBody, "obsidian").map((b) => b.raw) : [];
		const R = md.trim() ? parseBlocks(md, "notion") : [];
		const bToL = new Map<number, number>();
		for (const [li, bi] of lcsPairs(L.map(obsidianKey), base.map((x) => obsidianKey(x.o)))) if (base[bi].o) bToL.set(bi, li);
		const flat: { key: string; seg: number; k: number }[] = [];
		base.forEach((x, i) => x.n.forEach((c, k) => flat.push({ key: notionKey(c), seg: i, k })));
		const bySeg = new Map<number, [number, number][]>();
		for (const [fi, ri] of lcsPairs(flat.map((f) => f.key), R.map((b) => notionKey(b.raw)))) {
			const f = flat[fi];
			const l = bySeg.get(f.seg) ?? [];
			l.push([f.k, ri]);
			bySeg.set(f.seg, l);
		}
		const bToR = new Map<number, [number, number]>();
		for (const [seg, list] of bySeg) {
			if (list.length !== base[seg].n.length) continue;
			if (!list.every(([k, ri], i) => k === i && (i === 0 || ri === list[i - 1][1] + 1))) continue;
			bToR.set(seg, [list[0][1], list[list.length - 1][1]]);
		}
		// Each side's changes as hunks in base coordinates: base segments [s, e) became side items [from, to).
		type Hunk = { side: "L" | "R"; s: number; e: number; from: number; to: number };
		const hunksOf = (side: "L" | "R"): Hunk[] => {
			const map = side === "L" ? bToL : bToR;
			const first = (b: number) => (side === "L" ? bToL.get(b)! : bToR.get(b)![0]);
			const last = (b: number) => (side === "L" ? bToL.get(b)! : bToR.get(b)![1]);
			const out: Hunk[] = [];
			let pb = -1, pe = -1;
			for (const b of [...[...map.keys()].sort((x, y) => x - y), base.length]) {
				let s = pb + 1, e = b;
				if (side === "L") {
					// Segments without Obsidian text (hidden Notion blocks) are not local content.
					while (s < e && !base[s].o) s++;
					while (e > s && !base[e - 1].o) e--;
				}
				const from = pe + 1, to = b < base.length ? first(b) : side === "L" ? L.length : R.length;
				if (s < e || from < to) out.push({ side, s, e, from, to });
				if (b < base.length) {
					pb = b;
					pe = last(b);
				}
			}
			return out;
		};
		const hunks = [...hunksOf("L"), ...hunksOf("R")];
		// Changes conflict only when they touch the same base blocks (or insert at the same place).
		const overlaps = (a: Hunk, b: Hunk) => {
			if (a.side === b.side) return false;
			if (a.s < a.e && b.s < b.e) return a.s < b.e && b.s < a.e;
			if (a.s === a.e && b.s === b.e) return a.s === b.s;
			const [ins, rep] = a.s === a.e ? [a, b] : [b, a];
			return ins.s > rep.s && ins.s < rep.e;
		};
		const group = hunks.map((_, i) => i);
		const find = (i: number): number => (group[i] === i ? i : (group[i] = find(group[i])));
		for (let i = 0; i < hunks.length; i++) for (let j = i + 1; j < hunks.length; j++) if (overlaps(hunks[i], hunks[j])) group[find(i)] = find(j);
		const groups = new Map<number, Hunk[]>();
		hunks.forEach((h, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), h]));
		const ordered = [...groups.values()]
			.map((hs) => ({ hs, s: Math.min(...hs.map((h) => h.s)), e: Math.max(...hs.map((h) => h.e)) }))
			.sort((x, y) => x.s - y.s || x.e - y.e);
		// Side slice that corresponds to base [s, e) (everything between the matched neighbours).
		const sliceOf = (side: "L" | "R", s: number, e: number): [number, number] => {
			const map = side === "L" ? bToL : bToR;
			let from = 0, to = side === "L" ? L.length : R.length;
			for (const [b, v] of map) {
				const lo = typeof v === "number" ? v : v[0], hi = typeof v === "number" ? v : v[1];
				if (b < s) from = Math.max(from, hi + 1);
				else if (b >= e) to = Math.min(to, lo);
			}
			return [from, to];
		};
		type Piece = { text: string } | { remote: Block[] } | { conflict: number };
		const pieces: Piece[] = [];
		const conflicts: { local: string[]; remote: Block[] }[] = [];
		const kctx = this.notionToObsKeyCtx(run);
		let pos = 0;
		const untouched = (upTo: number) => {
			for (; pos < upTo; pos++) if (bToL.has(pos)) pieces.push({ text: L[bToL.get(pos)!] });
		};
		for (const g of ordered) {
			untouched(g.s);
			if (g.hs.length === 1) {
				const h = g.hs[0];
				if (h.side === "L") L.slice(h.from, h.to).forEach((text) => pieces.push({ text }));
				else pieces.push({ remote: R.slice(h.from, h.to) });
			} else {
				const [lf, lt] = sliceOf("L", g.s, g.e);
				const [rf, rt] = sliceOf("R", g.s, g.e);
				const loc = L.slice(lf, lt), rem = R.slice(rf, rt);
				if (looseKey(convertBlocks(rem.filter((x) => !this.hiddenSubpage(x)), kctx)) === looseKey(loc.join("\n\n"))) loc.forEach((text) => pieces.push({ text }));
				else {
					conflicts.push({ local: loc, remote: rem });
					pieces.push({ conflict: conflicts.length - 1 });
				}
			}
			pos = Math.max(pos, g.e);
		}
		untouched(base.length);
		// Blocks changed differently on both sides.
		let choices: RegionChoice[] = conflicts.map(() => "both");
		if (conflicts.length && run.auto) {
			// Never guess in the background: leave it for the user.
			run.conflicts?.push(path);
			return { status: "conflict", path, pageId, message: `${conflicts.length}` };
		}
		if (conflicts.length) {
			const regions = conflicts.map((c) => ({ local: c.local.join("\n\n"), remote: convertBlocks(c.remote.filter((x) => !this.hiddenSubpage(x)), kctx) }));
			if (run.policy === "ask" && this.ui.resolveRegions) {
				const answer = await this.ui.resolveRegions(path, regions);
				if (!answer) return { status: "skipped", path, pageId, message: "Merge cancelled" };
				choices = answer;
			}
		}
		// Convert the Notion side where it wins (download its media first).
		const assetMap = new Map<string, string>(Object.entries(st.assets ?? {}));
		const remoteBlocks = pieces.flatMap((p) => ("remote" in p ? p.remote : "conflict" in p && choices[p.conflict] !== "local" ? conflicts[p.conflict].remote : []));
		await this.downloadAssets(remoteBlocks, path, assetMap);
		const ctx = this.obsCtx(path, run, assetMap);
		const conv = (blocks: Block[]) => blocks.filter((x) => !this.hiddenSubpage(x)).map((x) => convertBlocks([x], ctx)).filter((x) => x.trim());
		const parts: string[] = [];
		for (const p of pieces) {
			if ("text" in p) parts.push(p.text);
			else if ("remote" in p) parts.push(...conv(p.remote));
			else {
				const c = conflicts[p.conflict];
				const ch = choices[p.conflict];
				if (ch === "local" || ch === "both") parts.push(...c.local);
				if (ch === "remote" || ch === "both") parts.push(...conv(c.remote));
			}
		}
		const merged = joinWithLocalSeparators(parts, localBody);
		const content = await this.vault.read(path);
		await this.vault.backup(path, content, "before-merge");
		await this.vault.backup(`notion/${pageId}.md`, md, "before-merge");
		await this.vault.write(path, `${splitFrontmatter(content).fm}${merged}\n`);
		await this.state.savePage({ ...st, assets: Object.fromEntries(assetMap) });
		this.links.set(pageId, path);
		const r = await this.push(path, { ...run, force: true });
		if (r.status === "pushed" || r.status === "unchanged") {
			this.ui.log(`⇋ merged ${path}${conflicts.length ? ` (${conflicts.length} conflict${conflicts.length > 1 ? "s" : ""})` : ""}`);
			return { status: "merged", path, pageId, message: conflicts.length ? `${conflicts.length}` : undefined };
		}
		return r;
	}

	/** Build the note body for a Notion page, reusing untouched local blocks. */
	async planPull(md: string, path: string, st: PageState | null, localBody: string, run: RunCtx, download: boolean) {
		const chunks = md.trim() ? parseBlocks(md, "notion") : [];
		const keys = chunks.map((c) => notionKey(c.raw));
		const reuse: (string | null)[] = chunks.map(() => null);
		const skip = new Set<number>();
		// Tier 1 – exact Notion chunks from the last sync → previous Obsidian text.
		if (st?.segments?.length) {
			const flat: { key: string; seg: number; k: number }[] = [];
			st.segments.forEach((s, i) => s.n.forEach((c, k) => flat.push({ key: notionKey(c), seg: i, k })));
			const pairs = lcsPairs(flat.map((f) => f.key), keys);
			const bySeg = new Map<number, [number, number][]>();
			for (const [fi, ci] of pairs) {
				const f = flat[fi];
				const l = bySeg.get(f.seg) ?? [];
				l.push([f.k, ci]);
				bySeg.set(f.seg, l);
			}
			for (const [seg, list] of bySeg) {
				const s = st.segments[seg];
				if (list.length !== s.n.length) continue;
				const ok = list.every(([k, ci], idx) => k === idx && (idx === 0 || ci === list[idx - 1][1] + 1));
				if (!ok) continue;
				reuse[list[0][1]] = s.o;
				for (const [, ci] of list.slice(1)) skip.add(ci);
			}
		}
		// Tier 2 – a local block with the same content keeps its exact text.
		const kctx = this.notionToObsKeyCtx(run);
		const localBlocks = localBody.trim() ? parseBlocks(localBody, "obsidian").map((b) => b.raw) : [];
		if (localBlocks.length) {
			const used = new Set(reuse.filter(Boolean).map((o) => obsidianKey(o as string)));
			const freeLocal = localBlocks.filter((b) => !used.has(obsidianKey(b)));
			const openIdx = chunks.map((_, i) => i).filter((i) => reuse[i] === null && !skip.has(i) && !this.hiddenSubpage(chunks[i]));
			const openKeys = openIdx.map((i) => looseKey(convertBlocks([chunks[i]], kctx)));
			const pairs = lcsPairs(openKeys, freeLocal.map(looseKey));
			for (const [a, b] of pairs) if (openKeys[a]) reuse[openIdx[a]] = freeLocal[b];
		}
		// Tier 3 – convert (download media first).
		const assetMap = new Map<string, string>(Object.entries(st?.assets ?? {}));
		const toConvert = chunks.filter((_, i) => reuse[i] === null && !skip.has(i));
		if (download) await this.downloadAssets(toConvert, path, assetMap);
		const ctx = this.obsCtx(path, run, assetMap);
		const segments: Segment[] = [];
		const parts: string[] = [];
		chunks.forEach((c, i) => {
			if (skip.has(i)) {
				if (segments.length) segments[segments.length - 1].n.push(c.raw);
				return;
			}
			const text = reuse[i] ?? (this.hiddenSubpage(c) ? "" : convertBlocks([c], ctx));
			if (!text.trim()) {
				// Empty Notion blocks ride along with the previous block.
				if (segments.length) segments[segments.length - 1].n.push(c.raw);
				else segments.push({ o: "", n: [c.raw] });
				return;
			}
			segments.push({ o: text, n: [c.raw] });
			parts.push(text);
		});
		// A leading empty segment must merge forward to keep "o" meaningful.
		if (segments.length > 1 && segments[0].o === "") {
			segments[1].n.unshift(...segments[0].n);
			segments.shift();
		}
		return { body: joinWithLocalSeparators(parts, localBody), segments, assets: Object.fromEntries(assetMap) };
	}

	/** Sub-page blocks are kept in Notion but hidden in notes (the sub pages are files in the folder). */
	private hiddenSubpage(b: Block): boolean {
		return !this.settings.subpageLinks && b.type === "tag" && (b.name === "page" || b.name === "database");
	}

	private async downloadAssets(blocks: Block[], notePath: string, map: Map<string, string>): Promise<void> {
		if (!this.settings.downloadAssets) return;
		const md = blocks.map((b) => b.raw).join("\n\n");
		const refs: AssetRef[] = collectAssets(md);
		for (const ref of refs) {
			const key = stableUrl(ref.url);
			if (!isNotionHosted(ref.url)) continue;
			const known = map.get(key);
			if (known && (await this.vault.exists(known))) continue;
			if (known) {
				// Attachment managers (e.g. Attachment Steward) may have moved the file – find it by name.
				const moved = this.vault.resolveLinkpath(known.split("/").pop()!, notePath);
				if (moved) {
					map.set(key, moved);
					continue;
				}
			}
			try {
				const { data, contentType } = await this.api.download(ref.url);
				let name = decodeURIComponent(key.split("?")[0].split("/").pop() || "file");
				if (!/\.[a-z0-9]{2,5}$/i.test(name)) name += `.${extFromMime(contentType) || "bin"}`;
				name = safeFileName(name, "file");
				const target = await this.vault.attachmentPathFor(name, notePath);
				await this.vault.writeBinary(target, data);
				map.set(key, target);
				this.ui.log(`  ⤵ ${target}`);
			} catch (e) {
				this.ui.log(`Could not download ${ref.url.split("?")[0]}: ${(e as Error).message}`);
			}
		}
	}

	// ------------------------------------------------------------ path planning

	/** Where a not-yet-linked Notion page should live in the vault. */
	/** Path for a page pulled into a folder the user chose (sub pages nest below it). */
	private pathInFolder(folder: string, page: NotionPage, hasChildren: boolean): string {
		const title = safeFileName(pageTitle(page) || "Untitled");
		if (hasChildren && this.settings.folderNotes) return joinPath(folder, title, `${title}.md`);
		return joinPath(folder, `${title}.md`);
	}

	async plannedPath(page: NotionPage, run: RunCtx, hasChildren: boolean): Promise<string> {
		const title = safeFileName(pageTitle(page) || "Untitled");
		const folder = await this.folderForParent(page, run, 0);
		if (hasChildren && this.settings.folderNotes) return joinPath(folder, title, `${title}.md`);
		return joinPath(folder, `${title}.md`);
	}

	/**
	 * The planned path, or "<name> (Notion).md", "<name> (Notion 2).md" … when the
	 * path already belongs to another page (Notion allows duplicate titles).
	 */
	private async freePath(path: string, pageId: string): Promise<string> {
		let candidate = path;
		for (let n = 1; await this.vault.exists(candidate); n++) {
			const other = this.idOf(candidate);
			if (!other || other === pageId) break;
			candidate = path.replace(/\.md$/, n === 1 ? " (Notion).md" : ` (Notion ${n}).md`);
		}
		return candidate;
	}

	/** Vault folder that holds the children of a Notion page. */
	private async folderOfPage(pageId: string, run: RunCtx, depth: number): Promise<string> {
		const id = pageId.replace(/-/g, "");
		const root = extractNotionId(this.settings.rootPageId);
		if (this.settings.rootMode === "page" && root === id) return this.settings.pullFolder;
		const mapped = this.links.folderForPage(id);
		if (mapped !== null) return mapped;
		const linked = run.index.get(id);
		if (linked) {
			if (isFolderNote(linked)) return dirname(linked);
			return joinPath(dirname(linked), basename(linked));
		}
		const p = await this.page(run, id);
		const parentFolder = await this.folderForParent(p, run, depth + 1);
		return joinPath(parentFolder, safeFileName(pageTitle(p) || "Untitled"));
	}

	private async folderForParent(page: NotionPage, run: RunCtx, depth: number): Promise<string> {
		if (depth > 30) return this.settings.pullFolder;
		const parent = page.parent ?? { type: "workspace" };
		try {
			if (parent.type === "page_id" && parent.page_id) return await this.folderOfPage(parent.page_id, run, depth);
			if ((parent.type === "data_source_id" && parent.data_source_id) || (parent.type === "database_id" && parent.database_id)) {
				const info = await this.dataSourceInfo(run, parent.data_source_id ?? null, parent.database_id ?? null);
				const base = info.parentId ? await this.folderOfPage(info.parentId, run, depth + 1) : this.settings.pullFolder;
				return joinPath(base, safeFileName(info.title || "Database"));
			}
		} catch (e) {
			this.ui.log(`Could not resolve parent of ${pageTitle(page)}: ${(e as Error).message}`);
		}
		return this.settings.pullFolder;
	}

	private async dataSourceInfo(run: RunCtx, dsId: string | null, dbId: string | null) {
		const key = (dsId ?? dbId ?? "").replace(/-/g, "");
		const cached = run.dsTitles.get(key);
		if (cached) return cached;
		let info = { title: "Database", parentId: null as string | null, parentType: "workspace" };
		try {
			if (dsId) {
				const ds = await this.api.getDataSource(dsId);
				const title = (ds.title ?? []).map((t) => t.plain_text).join("");
				let parentId: string | null = null;
				const dbParent = ds.database_parent ?? null;
				if (dbParent?.page_id) parentId = dbParent.page_id;
				else if (ds.parent?.database_id) {
					const db = await this.api.getDatabase(ds.parent.database_id);
					parentId = db.parent?.page_id ?? null;
					info.title = (db.title ?? []).map((t) => t.plain_text).join("") || title;
				}
				info = { title: info.title !== "Database" ? info.title : title || "Database", parentId, parentType: parentId ? "page" : "workspace" };
			} else if (dbId) {
				const db = await this.api.getDatabase(dbId);
				info = { title: (db.title ?? []).map((t) => t.plain_text).join("") || "Database", parentId: db.parent?.page_id ?? null, parentType: db.parent?.type ?? "workspace" };
			}
		} catch (e) {
			this.ui.log(`Could not read database info: ${(e as Error).message}`);
		}
		run.dsTitles.set(key, info);
		return info;
	}

	/** Resolve a selected database's dedicated vault destination. */
	private async dataSourceFolderFor(dataSourceId: string, run: RunCtx): Promise<string> {
		const id = dataSourceId.replace(/-/g, "");
		const configured = this.settings.dataSourceFolders?.[id]?.trim();
		if (configured) return configured.replace(/^\/+|\/+$/g, "");
		const info = await this.dataSourceInfo(run, id, null);
		const title = info.title.toLowerCase();
		if (title.includes("memor")) return "01-Memories";
		if (title.includes("document")) return "02-Documents";
		return this.settings.dataSourceFolder || "99-Sync-Test";
	}

	// ------------------------------------------------------------ bulk

	/** Push many notes (selection, folder or the whole vault). */
	async pushMany(paths: string[], opts: BulkOptions = {}): Promise<SyncResult[]> {
		const run = this.newRun(opts);
		run.bulk = paths.length > 1;
		const results: SyncResult[] = [];
		// Folder notes first so their pages exist before their children.
		const ordered = [...paths].sort((a, b) => Number(isFolderNote(b)) - Number(isFolderNote(a)) || a.split("/").length - b.split("/").length);
		let done = 0;
		for (const path of ordered) {
			if (opts.isCancelled?.()) break;
			opts.onProgress?.(done, ordered.length, path);
			if (!opts.force) {
				const id = this.idOf(path);
				if (id) {
					const st = await this.state.page(id);
					const { body } = splitFrontmatter(await this.vault.read(path));
					if (st && st.obsHash === hash(normBody(body)) && st.path === path) {
						results.push({ status: "unchanged", path, pageId: id });
						done++;
						continue;
					}
				}
			}
			results.push(await this.push(path, run));
			done++;
		}
		opts.onProgress?.(done, ordered.length, "");
		return results;
	}

	/**
	 * Pull pages (optionally with all their sub pages).
	 * folder: put the chosen pages (not yet in the vault) into this vault folder – it is created when
	 * missing; their sub pages nest below them.
	 */
	async pullMany(pageIds: string[], opts: BulkOptions & { recursive?: boolean; folder?: string } = {}): Promise<SyncResult[]> {
		const run = this.newRun(opts);
		run.bulk = true;
		const results: SyncResult[] = [];
		const queue = pageIds.map((id) => ({ id: extractNotionId(id)!, hasChildren: undefined as boolean | undefined })).filter((q) => q.id);
		const chosen = new Set(queue.map((q) => q.id));
		const seen = new Set<string>();
		let done = 0;
		while (queue.length) {
			if (opts.isCancelled?.()) break;
			const { id } = queue.shift()!;
			if (seen.has(id)) continue;
			seen.add(id);
			opts.onProgress?.(done, done + queue.length + 1, id);
			const where: { folder?: string } = {};
			if (opts.folder !== undefined && chosen.has(id) && !run.index.has(id)) where.folder = opts.folder.replace(/^\/+|\/+$/g, "");
			const r = await this.pull(id, run, where);
			results.push(r);
			done++;
			if (opts.recursive) {
				for (const child of await this.childPagesOf(id, run)) if (!seen.has(child)) queue.push({ id: child, hasChildren: undefined });
			}
		}
		opts.onProgress?.(done, done, "");
		return results;
	}

	private async childPagesOf(pageId: string, run: RunCtx): Promise<string[]> {
		const out: string[] = [];
		try {
			for (const b of await this.api.listChildren(pageId)) {
				if (b.type === "child_page") out.push(b.id.replace(/-/g, ""));
				else if (b.type === "child_database") {
					try {
						const db = await this.api.getDatabase(b.id);
						for (const ds of db.data_sources ?? []) {
							for (const row of await this.api.queryDataSource(ds.id)) {
								run.pages.set(row.id.replace(/-/g, ""), row);
								out.push(row.id.replace(/-/g, ""));
							}
						}
					} catch (e) {
						this.ui.log(`Could not read database: ${(e as Error).message}`);
					}
				}
			}
		} catch {
			/* no children */
		}
		return out;
	}

	/** Sync many linked notes, each in the direction it needs. */
	async syncMany(paths: string[], opts: BulkOptions = {}): Promise<SyncResult[]> {
		const run = this.newRun(opts);
		run.bulk = true;
		const results: SyncResult[] = [];
		let done = 0;
		for (const path of paths) {
			if (opts.isCancelled?.()) break;
			opts.onProgress?.(done, paths.length, path);
			try {
				results.push(await this.sync(path, run));
			} catch (e) {
				results.push({ status: "error", path, message: (e as Error).message });
			}
			done++;
		}
		opts.onProgress?.(done, paths.length, "");
		return results;
	}

	/** Pull every page the integration can see. */
	async pullWorkspace(opts: BulkOptions = {}): Promise<SyncResult[]> {
		const run = this.newRun(opts);
		run.bulk = true;
		this.ui.log("Listing Notion pages…");
		const pages = await this.api.searchAll("page", (n) => opts.onProgress?.(0, n, `listing ${n}`));
		for (const dsId of this.settings.dataSourceIds ?? []) {
			try {
				pages.push(...(await this.api.queryDataSource(dsId)).filter((p) => !p.in_trash && !p.archived));
			} catch (e) {
				this.ui.log(`Could not list selected database ${dsId}: ${(e as Error).message}`);
			}
		}
		const uniquePages = [...new Map(pages.map((p) => [p.id.replace(/-/g, ""), p])).values()];
		const ids = new Set(uniquePages.map((p) => p.id.replace(/-/g, "")));
		const hasChildren = new Set<string>();
		for (const p of uniquePages) {
			run.pages.set(p.id.replace(/-/g, ""), p);
			if (p.parent?.page_id) hasChildren.add(p.parent.page_id.replace(/-/g, ""));
		}
		// Parents before children so folder notes are placed first.
		const depthOf = (p: NotionPage, guard = 0): number => {
			const pid = p.parent?.page_id?.replace(/-/g, "");
			if (!pid || !ids.has(pid) || guard > 30) return 0;
			return 1 + depthOf(run.pages.get(pid)!, guard + 1);
		};
		const ordered = [...uniquePages].sort((a, b) => depthOf(a) - depthOf(b));
		const results: SyncResult[] = [];
		let done = 0;
		for (const p of ordered) {
			if (opts.isCancelled?.()) break;
			const id = p.id.replace(/-/g, "");
			opts.onProgress?.(done, ordered.length, pageTitle(p));
			const st = await this.state.page(id);
			const path = run.index.get(id);
			if (st && path && !opts.force && !this.remoteMaybeChanged(p, st)) {
				const { body } = splitFrontmatter(await this.vault.read(path).catch(() => ""));
				if (hash(normBody(body)) === st.obsHash) {
					results.push({ status: "unchanged", path, pageId: id });
					done++;
					continue;
				}
			}
			results.push(await this.pull(id, run, { knownHasChildren: hasChildren.has(id), ...(p.parent?.type === "data_source_id" && p.parent.data_source_id ? { folder: await this.dataSourceFolderFor(p.parent.data_source_id, run) } : {}) }));
			done++;
		}
		opts.onProgress?.(done, ordered.length, "");
		return results;
	}

	/** Import every row from one explicitly selected Notion database/data source. */
	async pullDataSource(dataSourceId: string, opts: BulkOptions = {}): Promise<SyncResult[]> {
		const id = extractNotionId(dataSourceId);
		if (!id) return [{ status: "error", message: "Invalid Notion data source ID." }];
		this.ui.log(`Listing rows in selected Notion database ${id}…`);
		const rows: NotionPage[] = await this.api.queryDataSource(id);
		const active = rows.filter((p) => !p.in_trash && !p.archived);
		this.ui.log(`Found ${active.length} active database row(s).`);
		const folder = await this.dataSourceFolderFor(id, this.newRun(opts));
		return this.pullMany(active.map((p) => p.id), { ...opts, folder });
	}

	/**
	 * Match every Notion page to the note at the same place in the vault and
	 * link them, without changing content on either side. Ideal after an import.
	 */
	async linkExisting(opts: BulkOptions = {}): Promise<SyncResult[]> {
		const run = this.newRun({ ...opts, conflictPolicy: "link" });
		const pages = await this.api.searchAll("page", (n) => opts.onProgress?.(0, n, `listing ${n}`));
		const hasChildren = new Set<string>();
		for (const p of pages) {
			run.pages.set(p.id.replace(/-/g, ""), p);
			if (p.parent?.page_id) hasChildren.add(p.parent.page_id.replace(/-/g, ""));
		}
		const results: SyncResult[] = [];
		let done = 0;
		for (const p of pages) {
			if (opts.isCancelled?.()) break;
			const id = p.id.replace(/-/g, "");
			opts.onProgress?.(done++, pages.length, pageTitle(p));
			if (run.index.has(id) || p.in_trash || p.archived) continue;
			const candidates = [await this.plannedPath(p, run, hasChildren.has(id))];
			if (hasChildren.has(id)) candidates.push(await this.plannedPath(p, run, false));
			let path: string | null = null;
			for (const c of candidates) if (await this.vault.exists(c)) path = c;
			if (!path) {
				// Same folder, name differs only in punctuation/case (importers sanitise names differently).
				const want = looseName(pageTitle(p));
				for (const c of candidates) {
					const dir = dirname(c);
					const hit = this.vault.listMarkdown().find((m) => dirname(m) === dir && looseName(basename(m)) === want && !this.idOf(m));
					if (hit) {
						path = hit;
						break;
					}
				}
			}
			if (!path) {
				if (hasChildren.has(id)) {
					const folder = this.settings.folderNotes ? dirname(candidates[0]) : candidates[0].replace(/\.md$/, "");
					this.links.setFolder(folder, id);
				}
				continue;
			}
			if (this.idOf(path)) continue;
			try {
				const md = await this.api.getMarkdown(id);
				const body = splitFrontmatter(await this.vault.read(path)).body;
				const plan = await this.planPull(md.markdown, path, null, body, run, false);
				await this.linkNote(path, id, p, body, md.markdown, plan.segments, run);
				results.push({ status: "linked", path, pageId: id });
			} catch (e) {
				results.push({ status: "error", path, pageId: id, message: (e as Error).message });
			}
		}
		opts.onProgress?.(pages.length, pages.length, "");
		return results;
	}

	/**
	 * What exists where: notes only in Obsidian, pages only in Notion, and the
	 * state of every linked pair. Costs one search request per 100 pages.
	 */
	async overview(onProgress?: (n: number) => void): Promise<Overview> {
		const pages = await this.api.searchAll("page", onProgress);
		const byId = new Map(pages.filter((p) => !p.in_trash && !p.archived).map((p) => [p.id.replace(/-/g, ""), p]));
		const index = this.buildIndex();
		const folderPages = new Set(Object.values(this.links.folders()));
		const linked: OverviewLinked[] = [];
		for (const [id, path] of index) {
			if (!(await this.vault.exists(path))) continue;
			const st = await this.state.page(id);
			const p = byId.get(id);
			let local: boolean | null = null;
			if (st) local = hash(normBody(splitFrontmatter(await this.vault.read(path)).body)) !== st.obsHash;
			linked.push({
				path,
				pageId: id,
				title: p ? pageTitle(p) : basename(path),
				local,
				remote: !p ? null : st ? p.last_edited_time !== st.notionEdited : null,
				missing: !p,
			});
		}
		const linkedPaths = new Set(linked.map((l) => l.path));
		const localOnly = this.notesIn("").filter((p) => !linkedPaths.has(p) && !index.has(this.idOf(p) ?? ""));
		const notionOnly = [...byId.values()].filter((p) => {
			const id = p.id.replace(/-/g, "");
			return !index.has(id) && !folderPages.has(id) && !this.isVaultRoot(id);
		});
		return { localOnly, notionOnly, linked };
	}

	/**
	 * One unattended sync round (used by automatic sync):
	 *  - linked notes changed on either side are synced (merged if both changed),
	 *  - notes created in Obsidian are created in Notion at the same path,
	 *  - pages created in Notion are pulled into the same path in the vault.
	 * Notes/pages older than `since` that were never linked are left alone unless `includeOld`.
	 */
	async autoSync(opts: { since: number; includeOld: boolean; push: boolean; pull: boolean; isCancelled?: () => boolean }): Promise<SyncResult[]> {
		const run = this.newRun({ conflictPolicy: "merge" });
		run.bulk = true;
		run.auto = true;
		run.conflicts = [];
		run.target = { kind: "auto" };
		const results: SyncResult[] = [];
		const pages = await this.api.searchAll("page");
		const byId = new Map(pages.filter((p) => !p.in_trash && !p.archived).map((p) => [p.id.replace(/-/g, ""), p]));
		// Page search omits database rows. Query only data sources explicitly selected by the user.
		for (const dsId of this.settings.dataSourceIds ?? []) {
			try {
				const rows = await this.api.queryDataSource(dsId);
				for (const row of rows) {
					if (row.in_trash || row.archived) continue;
					const id = row.id.replace(/-/g, "");
					byId.set(id, row);
					run.pages.set(id, row);
				}
			} catch (e) {
				const message = `Could not sync selected database ${dsId}: ${(e as Error).message}`;
				this.ui.log(message);
				results.push({ status: "error", message });
			}
		}
		for (const p of byId.values()) run.pages.set(p.id.replace(/-/g, ""), p);
		const busyNote = (path: string) => {
			// Do not fight with typing: skip notes edited in the last 20 s while open.
			const st = this.vault.stat(path);
			return !!st && !!this.vault.isOpen?.(path) && Date.now() - st.mtime < 20000;
		};

		// 1. Linked notes.
		for (const [id, path] of [...run.index]) {
			if (opts.isCancelled?.()) return results;
			if (!(await this.vault.exists(path)) || busyNote(path)) continue;
			const page = byId.get(id);
			const st = await this.state.page(id);
			if (!page || !st) continue;
			const localChanged = hash(normBody(splitFrontmatter(await this.vault.read(path)).body)) !== st.obsHash || this.renamedLocally(st, path);
			const remoteChanged = this.remoteMaybeChanged(page, st);
			if ((localChanged && !opts.push) || (remoteChanged && !opts.pull && !localChanged)) continue;
			if (localChanged || remoteChanged) results.push(await this.sync(path, run).catch((e) => ({ status: "error" as const, path, message: (e as Error).message })));
		}

		// 2. New notes in Obsidian → same path in Notion.
		if (opts.push) {
			const linkedPaths = new Set(run.index.values());
			for (const path of this.notesIn("")) {
				if (opts.isCancelled?.()) return results;
				if (linkedPaths.has(path) || this.idOf(path) || busyNote(path)) continue;
				const st = this.vault.stat(path);
				if (!opts.includeOld && (!st || st.ctime < opts.since)) continue;
				const { body } = splitFrontmatter(await this.vault.read(path));
				if (!normBody(body)) continue; // wait until the note has content
				results.push(await this.push(path, run));
			}
		}

		// 3. New pages in Notion → same path in the vault.
		if (opts.pull) {
			const folderPages = new Set(Object.values(this.links.folders()));
			const hasChildren = new Set<string>();
			for (const p of byId.values()) if (p.parent?.page_id) hasChildren.add(p.parent.page_id.replace(/-/g, ""));
			// Notion rounds created_time down to the minute.
			const sinceMinute = Math.floor(opts.since / 60000) * 60000;
			const fresh: NotionPage[] = [];
			for (const p of byId.values()) {
				const id = p.id.replace(/-/g, "");
				if (run.index.has(id) || folderPages.has(id) || this.isVaultRoot(id)) continue;
				if (!opts.includeOld && Date.parse(p.created_time) < sinceMinute) continue;
				// Synced before but no longer linked: its note was deleted in the vault – do not bring it back.
				if (await this.state.page(id)) continue;
				fresh.push(p);
			}
			// Parents first so their folders exist before their children.
			const depth = (p: NotionPage, g = 0): number => {
				const pid = p.parent?.page_id?.replace(/-/g, "");
				const parent = pid ? byId.get(pid) : undefined;
				return parent && g < 30 ? 1 + depth(parent, g + 1) : 0;
			};
			fresh.sort((a, b) => depth(a) - depth(b));
			for (const p of fresh) {
				if (opts.isCancelled?.()) return results;
				const id = p.id.replace(/-/g, "");
				results.push(await this.pull(id, run, { knownHasChildren: hasChildren.has(id), ...(p.parent?.type === "data_source_id" && p.parent.data_source_id ? { folder: await this.dataSourceFolderFor(p.parent.data_source_id, run) } : {}) }));
			}
		}
		for (const c of run.conflicts) if (!results.some((r) => r.path === c && r.status === "conflict")) results.push({ status: "conflict", path: c });
		return results;
	}

	/** Collect pushable notes under a folder ("" = whole vault). */
	notesIn(folder: string): string[] {
		const ex = this.settings.excludeFolders.map((f) => f.replace(/\/+$/, "")).filter(Boolean);
		return this.vault
			.listMarkdown()
			.filter((p) => !folder || p === folder || p.startsWith(`${folder}/`))
			.filter((p) => !ex.some((e) => p === e || p.startsWith(`${e}/`)))
			.filter((p) => !p.startsWith(".") && !p.includes("/."));
	}

	/** Forget the link of a note (does not touch Notion). */
	async unlink(path: string): Promise<void> {
		const id = this.idOf(path);
		if (id) {
			await this.state.removePage(id);
			this.links.removeId(id);
		}
		await this.vault.updateFrontmatter(path, (f) => {
			delete f[this.settings.idKey];
			if (this.settings.urlKey) delete f[this.settings.urlKey];
		});
	}
}

/**
 * Join blocks with blank lines, but keep the original spacing between blocks
 * that are unchanged neighbours in the local note (so untouched notes stay byte-identical).
 */
export function joinWithLocalSeparators(parts: string[], localBody: string): string {
	if (!parts.length) return "";
	const local = localBody.trim() ? parseBlocks(localBody, "obsidian") : [];
	if (!local.length) return parts.join("\n\n");
	const lines = localBody.split("\n");
	const seps: string[] = local.map((b, j) => {
		const next = local[j + 1];
		if (!next || b.le === undefined || next.ls === undefined) return "\n\n";
		return "\n" + lines.slice(b.le + 1, next.ls).map((l) => `${l}\n`).join("");
	});
	const pairs = lcsPairs(parts.map(obsidianKey), local.map((b) => obsidianKey(b.raw)));
	const at = new Map<number, number>(pairs);
	let out = parts[0];
	for (let k = 1; k < parts.length; k++) {
		const a = at.get(k - 1), b = at.get(k);
		const sep = a !== undefined && b === a + 1 ? seps[a] : "\n\n";
		out += sep + parts[k];
	}
	return out;
}

/** Does a note name stand for this page title? (File names cannot hold : ? / …; duplicates get " (Notion N)".) */
function titleMatches(pageTitleText: string, noteTitle: string): boolean {
	const safe = safeFileName(pageTitleText || "Untitled");
	return pageTitleText === noteTitle || safe === noteTitle || new RegExp(`^${escapeRegExp(safe)} \\(Notion(?: \\d+)?\\)$`).test(noteTitle);
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function looseName(s: string): string {
	return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function blockPlainText(b: NotionBlock): string {
	const v = b[b.type] as { rich_text?: { plain_text: string }[] } | undefined;
	return (v?.rich_text ?? []).map((t) => t.plain_text).join("");
}
