import type { ConflictChoice } from "./sync/engine";
import type { LinkData } from "./sync/links";

export interface BridgeSettings {
	token: string;
	apiVersion: string;
	rootMode: "page" | "workspace";
	rootPageId: string;
	fallbackParentId: string;
	pullFolder: string;
	excludeFolders: string;
	folderNotes: boolean;
	subpageLinks: boolean;
	downloadAssets: boolean;
	renameOnPull: boolean;
	syncProperties: boolean;
	idKey: string;
	urlKey: string;
	bulkPolicy: ConflictChoice | "ask";
	stateLocation: "plugin" | "vault";
	stateFolder: string;
	backupDays: number;
	language: "auto" | "en" | "az";
	statusBar: boolean;
	rps: number;
	linkInFrontmatter: boolean;
	newNoteTarget: "ask" | "auto" | "fixed";
	newNoteParentId: string;
	autoSync: boolean;
	autoSyncMinutes: number;
	/** Notes/pages created before this time are only synced automatically once linked. */
	autoSyncSince: number;
	autoSyncAll: boolean;
	/** Explicitly selected Notion data sources mirrored into the vault. */
	dataSourceIds: string[];
	/** Safe initial destination for selected database rows. */
	dataSourceFolder: string;
	/** Optional destination folder per selected Notion data source. */
	dataSourceFolders: Record<string, string>;
	autoPush: boolean;
	autoPull: boolean;
	/** Note ↔ page links (kept here so notes stay free of extra properties). */
	links: LinkData;
}

export const DEFAULT_SETTINGS: BridgeSettings = {
	token: "",
	apiVersion: "2026-12-01",
	rootMode: "page",
	rootPageId: "",
	fallbackParentId: "",
	pullFolder: "",
	excludeFolders: "_templates\n_attachments",
	folderNotes: true,
	subpageLinks: false,
	downloadAssets: true,
	renameOnPull: true,
	syncProperties: true,
	idKey: "notion-id",
	urlKey: "notion-url",
	bulkPolicy: "ask",
	stateLocation: "plugin",
	stateFolder: "_notion-bridge",
	backupDays: 14,
	language: "auto",
	statusBar: true,
	rps: 2.8,
	linkInFrontmatter: false,
	newNoteTarget: "ask",
	newNoteParentId: "",
	autoSync: false,
	autoSyncMinutes: 5,
	autoSyncSince: 0,
	autoSyncAll: false,
	dataSourceIds: [],
	dataSourceFolder: "99-Sync-Test",
	dataSourceFolders: {},
	autoPush: true,
	autoPull: true,
	links: { pages: {}, folders: {} },
};
