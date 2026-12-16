import { App, FuzzySuggestModal, MarkdownView, Menu, Notice, Plugin, PluginSettingTab, Setting, TAbstractFile, TFile, TFolder, normalizePath, requireApiVersion } from "obsidian";
import { extractNotionId, hash, notionPageUrl } from "./core/util";
import { setLanguage, t } from "./i18n";
import { NotionApi, pageTitle } from "./notion/api";
import { AdapterStorage, ObsidianVault, obsidianHttp, pruneBackups } from "./obsidian-port";
import { BridgeSettings, DEFAULT_SETTINGS } from "./settings";
import { ConflictChoice, ConflictInfo, ConflictRegion, EngineSettings, normBody, RegionChoice, splitFrontmatter, SyncEngine, SyncResult, TargetChoice } from "./sync/engine";
import { LinkStore } from "./sync/links";
import { SyncState } from "./sync/state";
import { ConfirmModal, ConflictModal, FolderSuggestModal, LogModal, NotionPathHelper, PagePickerModal, ProgressModal, RegionsModal, summarize, TargetModal, VaultPathModal } from "./ui/modals";
import { OVERVIEW_VIEW, OverviewView } from "./ui/overview";

const SECRET_ID = "notion-bridge-token";

type DataSourceOption = { id: string; title?: string };

class DataSourcePickerModal extends FuzzySuggestModal<DataSourceOption> {
	constructor(app: App, private sources: { id: string; title?: { plain_text: string }[] }[], private choose: (source: DataSourceOption) => void) {
		super(app);
		this.setPlaceholder("Search accessible Notion databases…");
	}
	getItems(): DataSourceOption[] {
		return this.sources.map((s) => ({ id: s.id, title: (s.title ?? []).map((x) => x.plain_text).join("") || "Untitled database" }));
	}
	getItemText(item: DataSourceOption): string { return item.title ?? item.id; }
	onChooseItem(item: DataSourceOption): void { this.choose(item); }
}

export default class NotionBridgePlugin extends Plugin {
	settings!: BridgeSettings;
	api!: NotionApi;
	engine!: SyncEngine;
	private state!: SyncState;
	private logLines: string[] = [];
	private statusEl: HTMLElement | null = null;
	private progress: ProgressModal | null = null;
	private bulkChoice: ConflictChoice | null = null;
	private busy = false;
	links!: LinkStore;
	private saveTimer: number | null = null;
	private autoTimer: number | null = null;
	private lastAuto = 0;

	async onload(): Promise<void> {
		await this.loadSettings();
		setLanguage(this.settings.language);
		const s = t();

		this.api = new NotionApi(obsidianHttp, { token: this.getToken(), version: this.settings.apiVersion, rps: this.settings.rps, log: (m) => this.log(m) });
		this.state = new SyncState(new AdapterStorage(this.app, () => this.stateDir()));
		const vault = new ObsidianVault(this.app, () => normalizePath(`${this.pluginDir()}/backups`));
		this.registerEvent(this.app.metadataCache.on("changed", (file) => vault.forget(file.path)));
		this.links = new LinkStore(this.settings.links, () => this.saveSoon());
		this.engine = new SyncEngine(
			this.api,
			vault,
			this.state,
			this.engineSettings(),
			{
				resolveConflict: (info) => this.askConflict(info),
				log: (m) => this.log(m),
				chooseTarget: (info) => new Promise<TargetChoice>((resolve) => new TargetModal(this.app, this.api, info, resolve, this.notionPaths()).open()),
				resolveRegions: (path, regions) => this.askRegions(path, regions),
			},
			this.links,
		);
		this.registerView(OVERVIEW_VIEW, (leaf) => new OverviewView(leaf, this));

		this.addSettingTab(new BridgeSettingTab(this.app, this));
		this.registerCommands();
		this.registerMenus();

		this.addRibbonIcon("refresh-ccw", s.ribbon, (evt) => this.ribbonMenu(evt));
		if (this.settings.statusBar) {
			this.statusEl = this.addStatusBarItem();
			this.statusEl.addClass("nb-status");
			this.statusEl.onClickEvent((evt) => this.ribbonMenu(evt));
			this.registerEvent(this.app.workspace.on("file-open", () => void this.refreshStatus()));
			this.registerEvent(this.app.vault.on("modify", (f) => {
				if (f === this.app.workspace.getActiveFile()) void this.refreshStatus();
			}));
			this.app.workspace.onLayoutReady(() => void this.refreshStatus());
		}
		// Keep links in step with renames, moves and deletions in the vault.
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.links.renamed(oldPath, file.path)));
		this.registerEvent(this.app.vault.on("delete", (file) => this.links.deleted(file.path)));
		// Links written by version 1.0 into front matter move into the plugin's own data.
		this.app.workspace.onLayoutReady(() => {
			window.setTimeout(() => {
				void this.engine.migrateFrontmatterLinks().then((n) => n && this.log(`Moved ${n} Notion link(s) out of note properties.`));
				// Version 1.0 kept the folder → page map in the state folder.
				void this.state.folderMap().then((old) => {
					for (const [folder, id] of Object.entries(old)) if (!this.links.folders()[folder]) this.links.setFolder(folder, id);
				});
			}, 3000);
		});
		this.app.workspace.onLayoutReady(() => {
			this.scheduleAutoSync();
			if (this.settings.autoSync) window.setTimeout(() => void this.runAutoSync(false), 15000);
		});
		this.app.workspace.onLayoutReady(() => void pruneBackups(this.app, normalizePath(`${this.pluginDir()}/backups`), this.settings.backupDays));
	}

	// ------------------------------------------------------------------ settings

	pluginDir(): string {
		return this.manifest.dir ?? normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}`);
	}

	stateDir(): string {
		return this.settings.stateLocation === "vault" ? normalizePath(this.settings.stateFolder || "_notion-bridge") : normalizePath(`${this.pluginDir()}/state`);
	}

	engineSettings(): EngineSettings {
		const st = this.settings;
		return {
			idKey: st.idKey || "notion-id",
			urlKey: st.urlKey,
			rootMode: st.rootMode,
			rootPageId: st.rootPageId,
			fallbackParentId: st.fallbackParentId,
			pullFolder: normalizePath(st.pullFolder || "/").replace(/^\/$/, ""),
			excludeFolders: [
				...st.excludeFolders.split("\n").map((x) => x.trim()).filter(Boolean),
				...(st.stateLocation === "vault" ? [st.stateFolder] : []),
			],
			downloadAssets: st.downloadAssets,
			renameOnPull: st.renameOnPull,
			syncProperties: st.syncProperties,
			folderNotes: st.folderNotes,
			subpageLinks: st.subpageLinks,
			linkInFrontmatter: st.linkInFrontmatter,
			newNoteTarget: st.newNoteTarget,
			newNoteParentId: st.newNoteParentId,
			dataSourceIds: st.dataSourceIds ?? [],
			dataSourceFolder: st.dataSourceFolder || "99-Sync-Test",
			dataSourceFolders: st.dataSourceFolders ?? {},
		};
	}

	hasToken(): boolean {
		return !!this.getToken();
	}

	/** Persist link changes without writing data.json on every keystroke-sized change. */
	private saveSoon(): void {
		if (this.saveTimer) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			void this.saveData(this.settings);
		}, 500);
	}

	/** (Re)start the automatic sync timer from the settings. */
	scheduleAutoSync(): void {
		if (this.autoTimer) window.clearInterval(this.autoTimer);
		this.autoTimer = null;
		if (!this.settings.autoSync) return;
		const ms = Math.max(1, this.settings.autoSyncMinutes) * 60000;
		this.autoTimer = window.setInterval(() => void this.runAutoSync(false), ms);
		this.registerInterval(this.autoTimer);
	}

	/** One automatic round: changed notes both ways, new notes and new pages at the same paths. */
	async runAutoSync(manual: boolean): Promise<void> {
		if (!this.hasToken() || this.busy) {
			if (manual && !this.hasToken()) new Notice(t().noToken);
			return;
		}
		this.busy = true;
		this.api.setToken(this.getToken());
		this.statusEl?.setText("Notion ⟳");
		let results: SyncResult[] = [];
		try {
			results = await this.engine.autoSync({
				since: this.settings.autoSyncSince || Date.now(),
				includeOld: this.settings.autoSyncAll,
				push: this.settings.autoPush,
				pull: this.settings.autoPull,
			});
			this.lastAuto = Date.now();
		} catch (e) {
			this.log(`✗ auto sync: ${(e as Error).message}`);
			if (manual) new Notice(`${t().name}: ${(e as Error).message}`, 8000);
		} finally {
			this.busy = false;
		}
		const changed = results.filter((r) => ["pushed", "created", "pulled", "merged", "linked"].includes(r.status));
		const conflicts = [...new Set(results.filter((r) => r.status === "conflict").map((r) => r.path))];
		if (changed.length || manual) this.log(`auto sync: ${summarize(results)}`);
		if (conflicts.length) new Notice(`${t().name}: ${t().autoConflicts.replace("{n}", String(conflicts.length))}`, 10000);
		else if (manual || changed.length) new Notice(`${t().name}: ${summarize(changed.length ? changed : results)}`, 4000);
		await this.refreshStatus();
		for (const leaf of this.app.workspace.getLeavesOfType(OVERVIEW_VIEW)) if (changed.length || conflicts.length) void (leaf.view as OverviewView).refresh();
	}

	onunload(): void {
		if (this.saveTimer) {
			window.clearTimeout(this.saveTimer);
			void this.saveData(this.settings);
		}
	}

	/** The token lives in Obsidian's secret storage (1.11.4+), otherwise in the plugin data. */
	getToken(): string {
		if (requireApiVersion("1.11.4")) {
			const secret = this.app.secretStorage.getSecret(SECRET_ID);
			if (secret) return secret;
		}
		return this.settings.token;
	}

	setToken(token: string): void {
		if (requireApiVersion("1.11.4")) {
			this.app.secretStorage.setSecret(SECRET_ID, token);
			this.settings.token = "";
		} else this.settings.token = token;
		this.api.setToken(token);
	}

	async loadSettings(): Promise<void> {
		const data = (await this.loadData()) as Partial<BridgeSettings> | null;
		this.settings = { ...DEFAULT_SETTINGS, ...(data ?? {}) };
		this.settings.links = { pages: { ...(this.settings.links?.pages ?? {}) }, folders: { ...(this.settings.links?.folders ?? {}) } };
		this.settings.dataSourceFolders = { ...(this.settings.dataSourceFolders ?? {}) };
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		setLanguage(this.settings.language);
		this.engine?.updateSettings(this.engineSettings());
		this.api?.configure({ version: this.settings.apiVersion, rps: this.settings.rps });
		this.state?.clearCache();
	}

	// ------------------------------------------------------------------ logging

	log(m: string): void {
		const line = `${new Date().toLocaleTimeString()}  ${m}`;
		this.logLines.push(line);
		if (this.logLines.length > 1000) this.logLines.splice(0, this.logLines.length - 1000);
		this.progress?.log(m);
		console.debug(`[Notion Bridge] ${m}`);
	}

	// ------------------------------------------------------------------ conflicts

	private askRegions(path: string, regions: ConflictRegion[]): Promise<RegionChoice[] | null> {
		return new Promise((resolve) => new RegionsModal(this.app, path, regions, resolve).open());
	}

	private askConflict(info: ConflictInfo): Promise<ConflictChoice> {
		if (this.bulkChoice && !(this.bulkChoice === "merge" && !info.canMerge)) return Promise.resolve(this.bulkChoice);
		return new Promise((resolve) => {
			new ConflictModal(this.app, info, !!this.progress, (choice, all) => {
				if (all) this.bulkChoice = choice;
				resolve(choice);
			}).open();
		});
	}

	// ------------------------------------------------------------------ guards

	private ready(): boolean {
		if (!this.getToken()) {
			new Notice(t().noToken);
			return false;
		}
		this.api.setToken(this.getToken());
		return true;
	}

	private activeFile(): TFile | null {
		const f = this.app.workspace.getActiveFile();
		if (!f || f.extension !== "md") {
			new Notice(t().noActive);
			return null;
		}
		return f;
	}

	private async single(fn: () => Promise<SyncResult>): Promise<void> {
		if (!this.ready() || this.busy) return;
		this.busy = true;
		const notice = new Notice(`${t().name}: ${t().working}`, 0);
		try {
			// Save the editor first so we push what the user sees.
			await this.app.workspace.getActiveViewOfType(MarkdownView)?.save();
			const r = await fn();
			notice.hide();
			const label = t().results[r.status] ?? r.status;
			new Notice(`${t().name}: ${r.path ?? ""} — ${label}${r.message ? `\n${r.message}` : ""}`, r.status === "error" ? 10000 : 4000);
		} catch (e) {
			notice.hide();
			new Notice(`${t().name}: ${(e as Error).message}`, 10000);
		} finally {
			this.busy = false;
			void this.refreshStatus();
		}
	}

	private async bulk(heading: string, fn: (p: ProgressModal) => Promise<SyncResult[]>): Promise<void> {
		if (!this.ready() || this.busy) return;
		this.busy = true;
		this.bulkChoice = null;
		const modal = new ProgressModal(this.app, heading);
		this.progress = modal;
		modal.open();
		let results: SyncResult[] = [];
		try {
			results = await fn(modal);
		} catch (e) {
			modal.log(`✗ ${(e as Error).message}`);
		} finally {
			modal.finish(results);
			this.progress = null;
			this.busy = false;
			this.bulkChoice = null;
			new Notice(`${t().name}: ${summarize(results)}`);
			void this.refreshStatus();
		}
	}

	private confirm(message: string, withPolicy: boolean): Promise<ConflictChoice | "ask" | null> {
		return new Promise((resolve) => {
			new ConfirmModal(this.app, message, this.settings.bulkPolicy, withPolicy, (ok, policy) => resolve(ok ? policy : null)).open();
		});
	}

	// ------------------------------------------------------------------ actions

	pushFile(file: TFile): Promise<void> {
		return this.single(() => this.engine.push(file.path));
	}

	pullFile(file: TFile): Promise<void> {
		const id = this.engine.idOf(file.path);
		if (!id) return this.pullIntoFile(file);
		return this.single(() => this.engine.pull(id, undefined, { path: file.path }));
	}

	/** Choose any Notion page and pull it into this note (e.g. a new, empty note). */
	pullIntoFile(file: TFile): Promise<void> {
		if (!this.ready()) return Promise.resolve();
		return new Promise((resolve) => {
			new PagePickerModal(this.app, this.api, false, (ids) => {
				if (!ids.length) return resolve();
				void this.single(() => this.engine.pullInto(file.path, ids[0])).then(resolve);
			}, t().pickIntoTitle.replace("{note}", file.basename)).open();
		});
	}

	/** Choose an existing Notion page and push this note into it. */
	pushIntoFile(file: TFile): Promise<void> {
		if (!this.ready()) return Promise.resolve();
		return new Promise((resolve) => {
			new PagePickerModal(this.app, this.api, false, (ids) => {
				if (!ids.length) return resolve();
				void this.single(() => this.engine.pushInto(file.path, ids[0])).then(resolve);
			}, t().pushIntoTitle.replace("{note}", file.basename)).open();
		});
	}

	/** Push with an explicit choice of where the note goes (even if the setting says "auto"). */
	pushFileChoosing(file: TFile): Promise<void> {
		if (!this.ready()) return Promise.resolve();
		return new Promise((resolve) => {
			new TargetModal(this.app, this.api, { path: file.path, title: file.basename, autoLabel: this.engine.noteFolder(file.path) }, (target) => {
				if (target.kind === "cancel") return resolve();
				const run = this.engine.newRun({ target });
				void this.single(() => this.engine.push(file.path, run)).then(resolve);
			}, this.notionPaths()).open();
		});
	}

	/** Remember a Notion page as the home of a vault folder. */
	chooseFolderTarget(folder: TFolder): void {
		if (!this.ready()) return;
		new PagePickerModal(this.app, this.api, false, (ids) => {
			if (!ids.length) return;
			this.links.setFolder(folder.isRoot() ? "" : folder.path, ids[0]);
			new Notice(`${t().name}: ${t().folderTargetSaved.replace("{folder}", folder.path || "/")}`);
		}, t().folderTargetTitle.replace("{folder}", folder.path || "/")).open();
	}

	syncFile(file: TFile): Promise<void> {
		return this.single(() => this.engine.sync(file.path));
	}

	async pushPaths(paths: string[], target?: TargetChoice): Promise<void> {
		if (!paths.length) return;
		const policy = paths.length > 1 ? await this.confirm(`${paths.length} → Notion`, true) : this.settings.bulkPolicy;
		if (policy === null) return;
		await this.bulk(t().progressTitle, (m) =>
			this.engine.pushMany(paths, {
				conflictPolicy: policy,
				target,
				onProgress: (d, n, l) => m.update(d, n, l),
				isCancelled: () => m.cancelled,
			}),
		);
	}

	/** Push several new notes to one place chosen in a dialog. */
	pushPathsChoosing(paths: string[]): Promise<void> {
		if (!paths.length || !this.ready()) return Promise.resolve();
		return new Promise((resolve) => {
			const first = paths[0];
			const title = paths.length === 1 ? this.engine.titleFor(first) : `${paths.length}`;
			new TargetModal(
				this.app,
				this.api,
				{ path: first, title, autoLabel: this.engine.noteFolder(first) },
				(target) => {
					if (target.kind === "cancel") return resolve();
					// "Push into this page" only makes sense for one note; for many it means "under".
					const tg: TargetChoice = target.kind === "link" && paths.length > 1 ? { kind: "under", pageId: target.pageId } : target;
					void this.pushPaths(paths, tg).then(resolve);
				},
				this.notionPaths(),
			).open();
		});
	}

	async syncPaths(paths: string[]): Promise<void> {
		if (!paths.length) return;
		await this.bulk(t().progressTitle, (m) =>
			this.engine.syncMany(paths, { conflictPolicy: "ask", onProgress: (d, n, l) => m.update(d, n, l), isCancelled: () => m.cancelled }),
		);
	}

	async pullIds(ids: string[], folder?: string): Promise<void> {
		if (!ids.length) return;
		await this.bulk(t().progressTitle, (m) =>
			this.engine.pullMany(ids, { folder, conflictPolicy: this.settings.bulkPolicy, onProgress: (d, n, l) => m.update(d, n, l), isCancelled: () => m.cancelled }),
		);
	}

	/** Pull pages into a vault folder the user picks or types (missing folders are created). */
	pullIdsIntoFolder(ids: string[], recursive = false): Promise<void> {
		if (!ids.length) return Promise.resolve();
		return new Promise((resolve) => {
			new VaultPathModal(this.app, (folder) => {
				if (folder === null) return resolve();
				void this.bulk(t().progressTitle, (m) =>
					this.engine.pullMany(ids, {
						recursive,
						folder,
						conflictPolicy: this.settings.bulkPolicy,
						onProgress: (d, n, l) => m.update(d, n, l),
						isCancelled: () => m.cancelled,
					}),
				).then(resolve);
			}).open();
		});
	}

	/** Live lookups for the "new location in Notion" box. */
	notionPaths(): NotionPathHelper {
		const run = this.engine.newRun();
		return {
			preview: (segments) => this.engine.previewNotionPath(segments, run),
			suggest: (segments, partial) => this.engine.suggestNotionPath(segments, partial, run),
		};
	}

	async openOverview(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(OVERVIEW_VIEW)[0];
		if (existing) {
			await this.app.workspace.revealLeaf(existing);
			await (existing.view as OverviewView).refresh();
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf(true);
		await leaf.setViewState({ type: OVERVIEW_VIEW, active: true });
		await this.app.workspace.revealLeaf(leaf);
	}

	async pullPaths(paths: string[]): Promise<void> {
		const ids = paths.map((p) => this.engine.idOf(p)).filter((x): x is string => !!x);
		if (!ids.length) {
			new Notice(t().notLinked);
			return;
		}
		await this.bulk(t().progressTitle, (m) =>
			this.engine.pullMany(ids, { conflictPolicy: this.settings.bulkPolicy, onProgress: (d, n, l) => m.update(d, n, l), isCancelled: () => m.cancelled }),
		);
	}

	async pushFolder(folder: TFolder): Promise<void> {
		const paths = this.engine.notesIn(folder.isRoot() ? "" : folder.path);
		await this.pushPaths(paths);
	}

	async pushVault(): Promise<void> {
		if (!this.ready()) return;
		const policy = await this.confirm(t().confirmVault, true);
		if (policy === null) return;
		await this.bulk(t().progressTitle, (m) =>
			this.engine.pushMany(this.engine.notesIn(""), { conflictPolicy: policy, onProgress: (d, n, l) => m.update(d, n, l), isCancelled: () => m.cancelled }),
		);
	}

	async selectDataSource(): Promise<void> {
		if (!this.ready()) return;
		try {
			const sources = (await this.api.searchAll("data_source")) as unknown as { id: string; title?: { plain_text: string }[] }[];
			if (!sources.length) {
				new Notice("No accessible Notion databases were found. Check the integration's database access.");
				return;
			}
			new DataSourcePickerModal(this.app, sources, (source) => {
				void (async () => {
					const ids = new Set(this.settings.dataSourceIds ?? []);
					ids.add(source.id.replace(/-/g, ""));
					this.settings.dataSourceIds = [...ids];
					await this.saveSettings();
					new Notice(`Selected database: ${source.title || "Untitled"}`);
				})();
			}).open();
		} catch (e) {
			new Notice(`Could not list Notion databases: ${(e as Error).message}`, 8000);
		}
	}

	async pullSelectedDataSources(): Promise<void> {
		if (!this.ready()) return;
		const ids = this.settings.dataSourceIds ?? [];
		if (!ids.length) {
			new Notice("Select your Memories database in plugin settings first.");
			return;
		}
		await this.bulk("Importing selected Notion database rows", async (m) => {
			const all: SyncResult[] = [];
			for (const id of ids) {
				if (m.cancelled) break;
				const rows = await this.engine.pullDataSource(id, {
					conflictPolicy: this.settings.bulkPolicy,
					onProgress: (d, n, label) => m.update(d, n, label),
					isCancelled: () => m.cancelled,
				});
				all.push(...rows);
			}
			return all;
		});
	}

	async pullWorkspace(): Promise<void> {
		if (!this.ready()) return;
		const policy = await this.confirm(t().confirmWorkspace, true);
		if (policy === null) return;
		await this.bulk(t().progressTitle, (m) =>
			this.engine.pullWorkspace({ conflictPolicy: policy, onProgress: (d, n, l) => m.update(d, n, l), isCancelled: () => m.cancelled }),
		);
	}

	async linkExisting(): Promise<void> {
		if (!this.ready()) return;
		const ok = await this.confirm(t().confirmLink, false);
		if (ok === null) return;
		await this.bulk(t().progressTitle, (m) =>
			this.engine.linkExisting({ onProgress: (d, n, l) => m.update(d, n, l), isCancelled: () => m.cancelled }),
		);
	}

	pickAndPull(): void {
		if (!this.ready()) return;
		new PagePickerModal(this.app, this.api, true, (ids, recursive, where) => {
			if (!ids.length) return;
			if (where === "choose") return void this.pullIdsIntoFolder(ids, recursive);
			void this.bulk(t().progressTitle, (m) =>
				this.engine.pullMany(ids, {
					recursive,
					conflictPolicy: this.settings.bulkPolicy,
					onProgress: (d, n, l) => m.update(d, n, l),
					isCancelled: () => m.cancelled,
				}),
			);
		}, undefined, true).open();
	}

	openInNotion(file: TFile): void {
		const id = this.engine.idOf(file.path);
		if (!id) {
			new Notice(t().notLinked);
			return;
		}
		window.open(notionPageUrl(id));
	}

	async showStatus(file: TFile): Promise<void> {
		if (!this.ready()) return;
		try {
			const st = await this.engine.status(file.path);
			new Notice(`${t().name}: ${t().statusLabel[st] ?? st}`);
		} catch (e) {
			new Notice(`${t().name}: ${(e as Error).message}`);
		}
	}

	/** Cheap, offline status for the status bar (no API calls). */
	async refreshStatus(): Promise<void> {
		if (!this.statusEl) return;
		const f = this.app.workspace.getActiveFile();
		this.statusEl.empty();
		if (!f || f.extension !== "md") return;
		const id = this.engine.idOf(f.path);
		if (!id) {
			this.statusEl.setText("Notion ○");
			this.statusEl.setAttr("aria-label", t().statusLabel.unlinked);
			return;
		}
		const st = await this.state.page(id);
		let changed = true;
		if (st) {
			const content = await this.app.vault.cachedRead(f);
			changed = hash(normBody(splitFrontmatter(content).body)) !== st.obsHash;
		}
		this.statusEl.setText(changed ? "Notion ◐" : "Notion ●");
		if (this.settings.autoSync && this.lastAuto) this.statusEl.setAttr("aria-label", `${changed ? t().statusLabel.local : t().statusLabel.synced} · auto ${new Date(this.lastAuto).toLocaleTimeString()}`);
		this.statusEl.setAttr("aria-label", changed ? t().statusLabel.local : t().statusLabel.synced);
	}

	// ------------------------------------------------------------------ registration

	private registerCommands(): void {
		const s = t();
		const withFile = (fn: (f: TFile) => unknown) => (checking: boolean) => {
			const f = this.app.workspace.getActiveFile();
			if (!f || f.extension !== "md") return false;
			if (!checking) void fn(f);
			return true;
		};
		this.addCommand({ id: "push-current", name: s.cmdPush, icon: "upload", checkCallback: withFile((f) => this.pushFile(f)) });
		this.addCommand({ id: "pull-current", name: s.cmdPull, icon: "download", checkCallback: withFile((f) => this.pullFile(f)) });
		this.addCommand({ id: "sync-current", name: s.cmdSync, icon: "refresh-ccw", checkCallback: withFile((f) => this.syncFile(f)) });
		this.addCommand({
			id: "force-push-current",
			name: s.cmdForcePush,
			icon: "upload",
			checkCallback: withFile((f) => this.single(() => this.engine.push(f.path, this.engine.newRun({ force: true })))),
		});
		this.addCommand({
			id: "force-pull-current",
			name: s.cmdForcePull,
			icon: "download",
			checkCallback: withFile((f) => {
				const id = this.engine.idOf(f.path);
				if (!id) return new Notice(t().notLinked);
				return this.single(() => this.engine.pull(id, this.engine.newRun({ force: true }), { path: f.path, force: true }));
			}),
		});
		this.addCommand({ id: "auto-sync-now", name: s.cmdAutoNow, icon: "refresh-cw", callback: () => void this.runAutoSync(true) });
		this.addCommand({ id: "open-overview", name: s.cmdOverview, icon: "arrow-left-right", callback: () => void this.openOverview() });
		this.addCommand({ id: "push-choose", name: s.cmdPushChoose, icon: "upload", checkCallback: withFile((f) => this.pushFileChoosing(f)) });
		this.addCommand({ id: "push-into", name: s.cmdPushInto, icon: "upload", checkCallback: withFile((f) => this.pushIntoFile(f)) });
		this.addCommand({ id: "pull-into", name: s.cmdPullInto, icon: "download", checkCallback: withFile((f) => this.pullIntoFile(f)) });
		this.addCommand({
			id: "folder-target",
			name: s.cmdFolderTarget,
			icon: "folder-input",
			checkCallback: withFile((f) => {
				const folder = f.parent;
				if (folder) this.chooseFolderTarget(folder);
			}),
		});
		this.addCommand({ id: "push-folder", name: s.cmdPushFolder, icon: "folder-up", callback: () => new FolderSuggestModal(this.app, (folder) => void this.pushFolder(folder)).open() });
		this.addCommand({ id: "push-vault", name: s.cmdPushVault, icon: "upload-cloud", callback: () => void this.pushVault() });
		this.addCommand({ id: "pull-pages", name: s.cmdPullPages, icon: "download-cloud", callback: () => this.pickAndPull() });
		this.addCommand({ id: "pull-workspace", name: s.cmdPullWorkspace, icon: "download-cloud", callback: () => void this.pullWorkspace() });
		this.addCommand({ id: "pull-selected-databases", name: "Pull selected database rows", icon: "database", callback: () => void this.pullSelectedDataSources() });
		this.addCommand({ id: "link-existing", name: s.cmdLinkExisting, icon: "link", callback: () => void this.linkExisting() });
		this.addCommand({ id: "open-in-notion", name: s.cmdOpenInNotion, icon: "external-link", checkCallback: withFile((f) => this.openInNotion(f)) });
		this.addCommand({ id: "status-current", name: s.cmdStatus, icon: "info", checkCallback: withFile((f) => this.showStatus(f)) });
		this.addCommand({
			id: "unlink-current",
			name: s.cmdUnlink,
			icon: "unlink",
			checkCallback: withFile(async (f) => {
				await this.engine.unlink(f.path);
				void this.refreshStatus();
			}),
		});
		this.addCommand({ id: "show-log", name: s.cmdLog, icon: "scroll-text", callback: () => new LogModal(this.app, this.logLines).open() });
	}

	private registerMenus(): void {
		const s = t();
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
				if (file instanceof TFolder) {
					menu.addItem((i) => i.setTitle(s.menuPushFolder).setIcon("folder-up").setSection("action").onClick(() => void this.pushFolder(file)));
					menu.addItem((i) => i.setTitle(s.menuFolderTarget).setIcon("folder-input").setSection("action").onClick(() => this.chooseFolderTarget(file)));
					return;
				}
				if (!(file instanceof TFile) || file.extension !== "md") return;
				const linked = !!this.engine.idOf(file.path);
				if (linked) {
					menu.addItem((i) => i.setTitle(s.menuSync).setIcon("refresh-ccw").setSection("action").onClick(() => void this.syncFile(file)));
					menu.addItem((i) => i.setTitle(s.menuPush).setIcon("upload").setSection("action").onClick(() => void this.pushFile(file)));
					menu.addItem((i) => i.setTitle(s.menuPull).setIcon("download").setSection("action").onClick(() => void this.pullFile(file)));
					menu.addItem((i) => i.setTitle(s.menuOpen).setIcon("external-link").setSection("action").onClick(() => this.openInNotion(file)));
				} else {
					menu.addItem((i) => i.setTitle(s.menuPushNew).setIcon("upload").setSection("action").onClick(() => void this.pushFileChoosing(file)));
					menu.addItem((i) => i.setTitle(s.menuPullInto).setIcon("download").setSection("action").onClick(() => void this.pullIntoFile(file)));
				}
			}),
		);
		this.registerEvent(
			this.app.workspace.on("files-menu", (menu: Menu, files: TAbstractFile[]) => {
				const paths: string[] = [];
				for (const f of files) {
					if (f instanceof TFolder) paths.push(...this.engine.notesIn(f.path));
					else if (f instanceof TFile && f.extension === "md") paths.push(f.path);
				}
				const unique = [...new Set(paths)];
				if (!unique.length) return;
				menu.addItem((i) => i.setTitle(`${s.menuPush} (${unique.length})`).setIcon("upload").setSection("action").onClick(() => void this.pushPaths(unique)));
				menu.addItem((i) => i.setTitle(`${s.menuPull} (${unique.length})`).setIcon("download").setSection("action").onClick(() => void this.pullPaths(unique)));
			}),
		);
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, _editor, info) => {
				const file = info.file;
				if (!file) return;
				menu.addItem((i) => i.setTitle(s.menuSync).setIcon("refresh-ccw").setSection("action").onClick(() => void this.syncFile(file)));
			}),
		);
	}

	private ribbonMenu(evt: MouseEvent): void {
		const s = t();
		const menu = new Menu();
		menu.addItem((i) => i.setTitle(s.cmdOverview).setIcon("arrow-left-right").onClick(() => void this.openOverview()));
		menu.addSeparator();
		const f = this.app.workspace.getActiveFile();
		if (f && f.extension === "md") {
			menu.addItem((i) => i.setTitle(s.cmdSync).setIcon("refresh-ccw").onClick(() => void this.syncFile(f)));
			menu.addItem((i) => i.setTitle(s.cmdPush).setIcon("upload").onClick(() => void this.pushFile(f)));
			menu.addItem((i) => i.setTitle(s.cmdPull).setIcon("download").onClick(() => void this.pullFile(f)));
			menu.addSeparator();
		}
		menu.addItem((i) => i.setTitle(s.cmdPullPages).setIcon("download-cloud").onClick(() => this.pickAndPull()));
		menu.addItem((i) => i.setTitle(s.cmdPushFolder).setIcon("folder-up").onClick(() => new FolderSuggestModal(this.app, (folder) => void this.pushFolder(folder)).open()));
		menu.addItem((i) => i.setTitle(s.cmdPushVault).setIcon("upload-cloud").onClick(() => void this.pushVault()));
		menu.addItem((i) => i.setTitle(s.cmdPullWorkspace).setIcon("download-cloud").onClick(() => void this.pullWorkspace()));
		menu.addItem((i) => i.setTitle(s.cmdLinkExisting).setIcon("link").onClick(() => void this.linkExisting()));
		menu.addSeparator();
		menu.addItem((i) => i.setTitle(s.cmdLog).setIcon("scroll-text").onClick(() => new LogModal(this.app, this.logLines).open()));
		menu.showAtMouseEvent(evt);
	}
}

// ---------------------------------------------------------------------------
// Settings tab
// ---------------------------------------------------------------------------

class BridgeSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: NotionBridgePlugin) {
		super(app, plugin);
	}

	display(): void {
		const s = t();
		const p = this.plugin;
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl).setName(s.sLanguage).addDropdown((d) =>
			d.addOptions({ auto: "Auto", en: "English", az: "Azərbaycanca" }).setValue(p.settings.language).onChange(async (v) => {
				p.settings.language = v as BridgeSettings["language"];
				await p.saveSettings();
				this.display();
			}),
		);

		new Setting(containerEl).setName(s.sConnection).setHeading();
		const status = containerEl.createDiv({ cls: "nb-muted" });
		new Setting(containerEl)
			.setName(s.sToken)
			.setDesc(s.sTokenDesc)
			.addText((tx) => {
				tx.inputEl.type = "password";
				tx.setPlaceholder("ntn_…").setValue(p.getToken()).onChange(async (v) => {
					p.setToken(v.trim());
					await p.saveSettings();
				});
			})
			.addButton((b) =>
				b.setButtonText(s.sTest).onClick(async () => {
					status.setText(s.working);
					try {
						const me = await p.api.me();
						status.setText(`✓ ${s.connected} ${me.bot?.workspace_name ?? me.name ?? me.id}`);
					} catch (e) {
						status.setText(`✗ ${s.connectionFailed}: ${(e as Error).message}`);
					}
				}),
			);

		new Setting(containerEl).setName(s.sMapping).setHeading();
		new Setting(containerEl)
			.setName(s.sRootMode)
			.setDesc(s.sRootModeDesc)
			.addDropdown((d) =>
				d.addOptions({ page: s.sRootPage, workspace: s.sRootWorkspace }).setValue(p.settings.rootMode).onChange(async (v) => {
					p.settings.rootMode = v as BridgeSettings["rootMode"];
					await p.saveSettings();
				}),
			);
		const pageSetting = (name: string, desc: string, key: "rootPageId" | "fallbackParentId" | "newNoteParentId") => {
			const setting = new Setting(containerEl).setName(name).setDesc(desc);
			// Show the chosen page by name, not only by its ID.
			const id = extractNotionId(p.settings[key]);
			if (id && p.hasToken()) {
				void p.api
					.getPage(id)
					.then((page) => {
						// Setting has a chaining then(): never return it from a promise callback.
						setting.setDesc(`${desc} ${s.sCurrentPage.replace("{title}", pageTitle(page) || "Untitled")}`);
					})
					.catch(() => undefined);
			}
			return setting
				.addText((tx) =>
					tx.setPlaceholder("https://www.notion.so/…").setValue(p.settings[key]).onChange(async (v) => {
						p.settings[key] = extractNotionId(v) ?? v.trim();
						await p.saveSettings();
					}),
				)
				.addButton((b) =>
					b.setButtonText(s.sChoose).onClick(() => {
						new PagePickerModal(this.app, p.api, false, (ids) => {
							if (!ids.length) return;
							p.settings[key] = ids[0];
							void p.saveSettings().then(() => this.display());
						}).open();
					}),
				);
		};
		pageSetting(s.sRootPageId, s.sRootPageIdDesc, "rootPageId");
		pageSetting(s.sFallback, s.sFallbackDesc, "fallbackParentId");
		new Setting(containerEl).setName(s.sPullFolder).setDesc(s.sPullFolderDesc).addText((tx) =>
			tx.setValue(p.settings.pullFolder).onChange(async (v) => {
				p.settings.pullFolder = v.trim();
				await p.saveSettings();
			}),
		);
		new Setting(containerEl).setName(s.sExclude).setDesc(s.sExcludeDesc).addTextArea((tx) =>
			tx.setValue(p.settings.excludeFolders).onChange(async (v) => {
				p.settings.excludeFolders = v;
				await p.saveSettings();
			}),
		);
		new Setting(containerEl)
			.setName(s.sNewNote)
			.setDesc(s.sNewNoteDesc)
			.addDropdown((d) =>
				d.addOptions({ ask: s.sNewNoteAsk, auto: s.sNewNoteAuto, fixed: s.sNewNoteFixed }).setValue(p.settings.newNoteTarget).onChange(async (v) => {
					p.settings.newNoteTarget = v as BridgeSettings["newNoteTarget"];
					await p.saveSettings();
					this.display();
				}),
			);
		if (p.settings.newNoteTarget === "fixed") pageSetting(s.sNewNotePage, "", "newNoteParentId");
		this.toggle(s.sFolderNotes, s.sFolderNotesDesc, "folderNotes");
		this.toggle(s.sSubpages, s.sSubpagesDesc, "subpageLinks");

		new Setting(containerEl).setName("Notion databases").setHeading();
		new Setting(containerEl)
			.setName("Selected databases")
			.setDesc(p.settings.dataSourceIds.length ? `${p.settings.dataSourceIds.length} database(s) selected. Their rows are included in automatic pull.` : "No databases selected. Add your Memories database to mirror its rows into Obsidian.")
			.addButton((b) => b.setButtonText("Select database").onClick(() => void p.selectDataSource()))
			.addButton((b) => b.setButtonText("Clear selection").onClick(async () => {
				p.settings.dataSourceIds = [];
				await p.saveSettings();
				this.display();
			}));
		new Setting(containerEl).setName("Database import folder").setDesc("New database rows are first imported here for a safe review.")
			.addText((tx) => tx.setValue(p.settings.dataSourceFolder || "99-Sync-Test").onChange(async (v) => {
				p.settings.dataSourceFolder = v.trim() || "99-Sync-Test";
				await p.saveSettings();
			}));
		if (p.settings.dataSourceIds.length) {
			for (const rawId of p.settings.dataSourceIds) {
				const id = rawId.replace(/-/g, "");
				const setting = new Setting(containerEl)
					.setName(`Folder for database ${id.slice(0, 8)}`)
					.setDesc("Default destinations: Memories → 01-Memories; Documents → 02-Documents. You can override each folder here.");
				void p.api.getDataSource(id).then((ds) => {
					const title = (ds.title ?? []).map((part) => part.plain_text).join("") || "Database";
					setting.setName(`Folder for ${title}`);
				}).catch(() => undefined);
				setting.addText((tx) => tx
					.setPlaceholder("Automatic folder based on database name")
					.setValue(p.settings.dataSourceFolders[id] ?? "")
					.onChange(async (value) => {
						if (value.trim()) p.settings.dataSourceFolders[id] = value.trim();
						else delete p.settings.dataSourceFolders[id];
						await p.saveSettings();
					}));
			}
			new Setting(containerEl).setName("Import selected database rows now").setDesc("Imports every row from selected databases into that database's configured folder.")
				.addButton((b) => b.setButtonText("Import rows").setCta().onClick(() => void p.pullSelectedDataSources()));
		}

		new Setting(containerEl).setName(s.sAutoHead).setHeading();
		new Setting(containerEl)
			.setName(s.sAuto)
			.setDesc(s.sAutoDesc)
			.addToggle((tg) =>
				tg.setValue(p.settings.autoSync).onChange(async (v) => {
					p.settings.autoSync = v;
					if (v && !p.settings.autoSyncSince) p.settings.autoSyncSince = Date.now();
					await p.saveSettings();
					p.scheduleAutoSync();
					this.display();
				}),
			);
		if (p.settings.autoSync) {
			new Setting(containerEl).setName(s.sAutoInterval).addSlider((sl) =>
				sl.setLimits(1, 60, 1).setValue(p.settings.autoSyncMinutes).onChange(async (v) => {
					p.settings.autoSyncMinutes = v;
					await p.saveSettings();
					p.scheduleAutoSync();
				}),
			);
			this.toggle(s.sAutoPush, "", "autoPush");
			this.toggle(s.sAutoPull, "", "autoPull");
			this.toggle(s.sAutoAll, s.sAutoAllDesc, "autoSyncAll");
		}

		new Setting(containerEl).setName(s.sBehaviour).setHeading();
		this.toggle(s.sDownload, s.sDownloadDesc, "downloadAssets");
		this.toggle(s.sRename, "", "renameOnPull");
		this.toggle(s.sProps, "", "syncProperties");
		new Setting(containerEl).setName(s.sPolicy).addDropdown((d) =>
			d
				.addOptions({ ask: s.policyAsk, local: s.keepLocal, remote: s.keepRemote, link: s.linkOnly, skip: s.skip })
				.setValue(p.settings.bulkPolicy)
				.onChange(async (v) => {
					p.settings.bulkPolicy = v as BridgeSettings["bulkPolicy"];
					await p.saveSettings();
				}),
		);
		this.toggle(s.sLinkFm, s.sLinkFmDesc, "linkInFrontmatter");
		new Setting(containerEl).setName(s.sIdKey).addText((tx) =>
			tx.setValue(p.settings.idKey).onChange(async (v) => {
				p.settings.idKey = v.trim() || "notion-id";
				await p.saveSettings();
			}),
		);
		new Setting(containerEl).setName(s.sUrlKey).addText((tx) =>
			tx.setValue(p.settings.urlKey).onChange(async (v) => {
				p.settings.urlKey = v.trim();
				await p.saveSettings();
			}),
		);
		new Setting(containerEl).setName(s.sState).setDesc(s.sStateDesc).addDropdown((d) =>
			d.addOptions({ plugin: s.sStatePlugin, vault: s.sStateVault }).setValue(p.settings.stateLocation).onChange(async (v) => {
				p.settings.stateLocation = v as BridgeSettings["stateLocation"];
				await p.saveSettings();
				this.display();
			}),
		);
		if (p.settings.stateLocation === "vault") {
			new Setting(containerEl).setName(s.sStateFolder).addText((tx) =>
				tx.setValue(p.settings.stateFolder).onChange(async (v) => {
					p.settings.stateFolder = v.trim() || "_notion-bridge";
					await p.saveSettings();
				}),
			);
		}
		new Setting(containerEl).setName(s.sBackups).setDesc(s.sBackupsDesc).addSlider((sl) =>
			sl.setLimits(1, 90, 1).setValue(p.settings.backupDays).onChange(async (v) => {
				p.settings.backupDays = v;
				await p.saveSettings();
			}),
		);
		this.toggle(s.sStatusBar, "", "statusBar");

		new Setting(containerEl).setName(s.sAdvanced).setHeading();
		new Setting(containerEl).setName(s.sVersion).addText((tx) =>
			tx.setValue(p.settings.apiVersion).onChange(async (v) => {
				p.settings.apiVersion = v.trim() || "2026-12-01";
				await p.saveSettings();
			}),
		);
		new Setting(containerEl).setName(s.sRps).setDesc(s.sRpsDesc).addSlider((sl) =>
			sl.setLimits(0.5, 3, 0.1).setValue(p.settings.rps).onChange(async (v) => {
				p.settings.rps = v;
				await p.saveSettings();
			}),
		);
	}

	private toggle(name: string, desc: string, key: "folderNotes" | "subpageLinks" | "downloadAssets" | "renameOnPull" | "syncProperties" | "statusBar" | "linkInFrontmatter" | "autoPush" | "autoPull" | "autoSyncAll"): void {
		const p = this.plugin;
		new Setting(this.containerEl).setName(name).setDesc(desc).addToggle((tg) =>
			tg.setValue(p.settings[key]).onChange(async (v) => {
				p.settings[key] = v;
				await p.saveSettings();
			}),
		);
	}
}
