const vscode = require('vscode');
const crypto = require('crypto');
const channels = require('./channels');

const VIEW_ID = 'consuloPlugins';
const REFRESH_COMMAND = 'consulo.plugins.refresh';
const SEARCH_COMMAND = 'consulo.plugins.search';
const RESTART_COMMAND = 'consulo.restartServer';
const CHECK_UPDATES_COMMAND = 'consulo.checkForUpdates';
const SELECT_CHANNEL_COMMAND = 'consulo.selectChannel';
const LAST_CHECK_KEY = 'consulo.updates.lastCheck';
const CHECK_INTERVAL = 24 * 60 * 60 * 1000;

const REASONS = {
    WRONG_PLATFORM: 'Not for this frontend',
    DEPENDENCY_NOT_LOADED: 'A dependency is not loaded',
    WRONG_PLATFORM_VERSION: 'Needs another platform version',
    DISABLED_BY_USER: 'Disabled',
    ERROR_WHILE_LOADING: 'Failed to load'
};

/**
 * The plugins of the Consulo server: the installed ones and the ones of the repository, searchable in the side bar, a
 * page per plugin, installing and uninstalling, and the restart which applies that.
 */
class PluginsView {
    constructor(context, request, log, restart, methods, builds) {
        this.context = context;
        this.request = request;
        this.log = log;
        this.restart = restart;
        this.canInstall = methods.has('consulo/plugins/install');
        this.canUninstall = methods.has('consulo/plugins/uninstall');
        this.canBrowse = methods.has('consulo/plugins/available');
        this.canUpdate = methods.has('consulo/updates/check') && methods.has('consulo/updates/apply');
        this.builds = builds;
        this.updates = undefined;
        this.updatesError = undefined;
        this.checkingUpdates = false;
        this.updatingPlatform = false;
        this.view = undefined;
        this.installed = [];
        this.available = undefined;
        this.availableError = undefined;
        this.loadingAvailable = false;
        this.restartRequired = false;
        this.busy = new Set();
        this.panels = new Map();
        // the search of the marketplace with filters, such as /extension:*.yaml, which the server resolves:
        // { query, ids, loading, error }
        this.search = undefined;
    }

    resolveWebviewView(view) {
        this.view = view;
        view.webview.options = { enableScripts: true };
        view.webview.html = listHtml(view.webview, this);
        view.webview.onDidReceiveMessage(message => this.onMessage(message));
        view.onDidDispose(() => this.view = undefined);
    }

    onMessage(message) {
        if (message.type === 'ready') {
            this.post();
        }
        else if (message.type === 'refresh') {
            this.load(true);
        }
        else if (message.type === 'open') {
            this.open(message.id);
        }
        else if (message.type === 'marketplace') {
            this.loadAvailable(false);
        }
        else if (message.type === 'install') {
            this.install(message.id);
        }
        else if (message.type === 'uninstall') {
            this.uninstall(message.id);
        }
        else if (message.type === 'restart') {
            this.restart();
        }
        else if (message.type === 'checkUpdates') {
            this.checkUpdates(true, false);
        }
        else if (message.type === 'update') {
            this.updatePlugins([message.id]);
        }
        else if (message.type === 'selectChannel') {
            selectChannel();
        }
        else if (message.type === 'updateAll') {
            this.updateAll();
        }
        else if (message.type === 'installAll') {
            this.installAll((message.id || '').split(',').filter(Boolean));
        }
        else if (message.type === 'search') {
            this.searchRepository(message.query);
        }
    }

    async load(refreshAvailable) {
        try {
            const result = await this.request('consulo/plugins/list', {});
            this.installed = ((result && result.plugins) || []).map(prepare);
            this.restartRequired = !!(result && result.restartRequired);
            this.log('plugins: ' + this.installed.length + ', loaded ' + this.installed.filter(plugin => plugin.loaded).length);
        }
        catch (error) {
            this.installed = [];
            this.log('plugins failed: ' + error.message);
        }
        if (refreshAvailable && this.available) {
            await this.loadAvailable(true);
            return;
        }
        this.changed();
    }

    async loadAvailable(refresh) {
        if (!this.canBrowse || this.loadingAvailable || (this.available && !refresh)) {
            this.changed();
            return;
        }
        this.loadingAvailable = true;
        this.availableError = undefined;
        this.changed();
        try {
            const result = await this.request('consulo/plugins/available', { refresh });
            this.available = ((result && result.plugins) || []).map(prepare);
            this.log('repository plugins: ' + this.available.length);
        }
        catch (error) {
            this.availableError = error.message;
            this.log('repository plugins failed: ' + error.message);
        }
        this.loadingAvailable = false;
        this.changed();
    }

    changed() {
        this.post();
        for (const [id, panel] of this.panels) {
            const plugin = this.find(id);
            if (plugin) {
                panel.title = plugin.name;
                panel.webview.html = detailsHtml(panel.webview, plugin, this);
            }
        }
    }

    post() {
        if (this.view) {
            this.view.webview.postMessage({
                type: 'plugins',
                installed: this.installed,
                available: this.available || [],
                availableLoaded: !!this.available,
                availableError: this.availableError,
                loadingAvailable: this.loadingAvailable,
                restartRequired: this.restartRequired,
                canUpdate: this.canUpdate,
                updates: this.updates,
                updatesError: this.updatesError,
                checkingUpdates: this.checkingUpdates,
                updatingPlatform: this.updatingPlatform,
                managedBuild: this.builds.isManaged(),
                channel: channels.currentChannel(),
                busy: [...this.busy],
                canInstall: this.canInstall,
                canUninstall: this.canUninstall,
                canBrowse: this.canBrowse,
                search: this.search
            });
        }
    }

    find(id) {
        return this.installed.find(plugin => plugin.id === id) || (this.available || []).find(plugin => plugin.id === id);
    }

    isInstalled(id) {
        return this.installed.some(plugin => plugin.id === id && !plugin.pendingUninstall);
    }

    focusSearch() {
        if (this.view) {
            this.view.show(false);
            this.view.webview.postMessage({ type: 'focusSearch' });
        }
    }

    open(id) {
        const plugin = this.find(id);
        if (!plugin) {
            return;
        }
        let panel = this.panels.get(id);
        if (panel) {
            panel.reveal();
            return;
        }
        panel = vscode.window.createWebviewPanel('consuloPlugin', plugin.name, vscode.ViewColumn.Active, { enableScripts: true });
        panel.webview.html = detailsHtml(panel.webview, plugin, this);
        panel.webview.onDidReceiveMessage(message => this.onMessage(message));
        panel.onDidDispose(() => this.panels.delete(id));
        this.panels.set(id, panel);
    }

    async install(id) {
        const plugin = this.find(id);
        if (!plugin || this.busy.has(id)) {
            return;
        }
        this.busy.add(id);
        this.changed();
        try {
            const result = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Consulo: installing ' + plugin.name },
                () => this.request('consulo/plugins/install', { ids: [id] })
            );
            const changed = (result && result.changed) || [];
            this.log('installed ' + changed.join(', '));
            await this.load(false);
            if (result && result.restartRequired) {
                const names = changed.map(other => (this.find(other) || { name: other }).name);
                this.askRestart('Installed ' + names.join(', ') + '.');
            }
        }
        catch (error) {
            vscode.window.showErrorMessage('Consulo: ' + plugin.name + ' was not installed: ' + error.message);
        }
        finally {
            this.busy.delete(id);
            this.changed();
        }
    }

    async uninstall(id) {
        const plugin = this.find(id);
        if (!plugin || this.busy.has(id)) {
            return;
        }
        const dependents = this.installed.filter(other => !other.pendingUninstall && other.dependencies.includes(id));
        const detail = dependents.length > 0
            ? 'These plugins depend on it and will not load: ' + dependents.map(other => other.name).join(', ') + '.'
            : 'It is removed when the server starts again.';
        const answer = await vscode.window.showWarningMessage('Uninstall ' + plugin.name + '?', { modal: true, detail }, 'Uninstall');
        if (answer !== 'Uninstall') {
            return;
        }
        this.busy.add(id);
        this.changed();
        try {
            const result = await this.request('consulo/plugins/uninstall', { ids: [id] });
            this.log('uninstalled ' + ((result && result.changed) || []).join(', '));
            await this.load(false);
            if (result && result.restartRequired) {
                this.askRestart('Uninstalled ' + plugin.name + '.');
            }
        }
        catch (error) {
            vscode.window.showErrorMessage('Consulo: ' + plugin.name + ' was not uninstalled: ' + error.message);
        }
        finally {
            this.busy.delete(id);
            this.changed();
        }
    }

    /**
     * @param refresh ask the repository again
     * @param notify tell about what was found with a notification, as the check on the start does
     */
    async checkUpdates(refresh, notify) {
        if (!this.canUpdate || this.checkingUpdates) {
            return;
        }
        this.checkingUpdates = true;
        this.updatesError = undefined;
        this.changed();
        try {
            const result = await this.request('consulo/updates/check', { refresh });
            this.updates = {
                platform: result && result.platform,
                plugins: ((result && result.plugins) || []).map(update => Object.assign(update, {
                    iconLight: dataUri(update.iconLight),
                    iconDark: dataUri(update.iconDark)
                }))
            };
            await this.context.globalState.update(LAST_CHECK_KEY, Date.now());
            this.log('updates: platform ' + (this.updates.platform ? this.updates.platform.version : 'none') + ', plugins ' + this.updates.plugins.length);
        }
        catch (error) {
            this.updatesError = error.message;
            this.log('update check failed: ' + error.message);
        }
        this.checkingUpdates = false;
        this.changed();

        if (notify && this.updates && (this.updates.platform || this.updates.plugins.length > 0)) {
            const parts = [];
            if (this.updates.platform) {
                parts.push('Consulo ' + this.updates.platform.version);
            }
            if (this.updates.plugins.length > 0) {
                parts.push(this.updates.plugins.length + (this.updates.plugins.length === 1 ? ' plugin' : ' plugins'));
            }
            const answer = await vscode.window.showInformationMessage('Consulo: updates are available: ' + parts.join(', ') + '.', 'Update All', 'Show');
            if (answer === 'Update All') {
                this.updateAll();
            }
            else if (answer === 'Show') {
                this.showTab('updates');
            }
        }
    }

    /**
     * Searches the marketplace with the query of the plugins page of the server - its filters, such as
     * /extension:*.yaml, find the plugins which support what the project has.
     */
    showQuery(query) {
        this.loadAvailable(false);
        vscode.commands.executeCommand(VIEW_ID + '.focus').then(() => {
            if (this.view) {
                this.view.webview.postMessage({ type: 'setQuery', query });
            }
        });
        this.searchRepository(query);
    }

    /**
     * Asks the server which plugins of the repository a query with filters matches; a query without filters the view
     * matches by itself.
     */
    async searchRepository(query) {
        if (!hasFilters(query)) {
            this.search = undefined;
            this.changed();
            return;
        }
        this.search = { query, ids: [], loading: true };
        this.changed();
        try {
            const ids = await this.request('consulo/plugins/search', { query }) || [];
            if (this.search && this.search.query === query) {
                this.search = { query, ids, loading: false };
            }
        }
        catch (error) {
            if (this.search && this.search.query === query) {
                this.search = { query, ids: [], loading: false, error: error.message };
            }
        }
        this.changed();
    }

    async installAll(ids) {
        const pending = ids.filter(id => !this.isInstalled(id) && !this.busy.has(id));
        if (pending.length === 0) {
            return;
        }
        pending.forEach(id => this.busy.add(id));
        this.changed();
        try {
            const result = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Consulo: installing ' + pending.length + ' plugins' },
                () => this.request('consulo/plugins/install', { ids: pending })
            );
            const changed = (result && result.changed) || [];
            this.log('installed ' + changed.join(', '));
            await this.load(false);
            if (result && result.restartRequired) {
                this.askRestart('Installed ' + changed.map(other => (this.find(other) || { name: other }).name).join(', ') + '.');
            }
        }
        catch (error) {
            vscode.window.showErrorMessage('Consulo: the plugins were not installed: ' + error.message);
        }
        finally {
            pending.forEach(id => this.busy.delete(id));
            this.changed();
        }
    }

    showTab(tab) {
        vscode.commands.executeCommand(VIEW_ID + '.focus').then(() => {
            if (this.view) {
                this.view.webview.postMessage({ type: 'showTab', tab });
            }
        });
    }

    async updatePlugins(ids, platformVersion) {
        const names = ids.map(id => ((this.updates && this.updates.plugins.find(update => update.id === id)) || { name: id }).name);
        ids.forEach(id => this.busy.add(id));
        this.changed();
        try {
            const result = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Consulo: updating ' + names.join(', ') },
                () => this.request('consulo/updates/apply', { ids, platformVersion: platformVersion || null })
            );
            this.log('updated ' + ((result && result.changed) || []).join(', '));
            if (this.updates) {
                this.updates.plugins = this.updates.plugins.filter(update => !ids.includes(update.id));
            }
            await this.load(false);
            return result;
        }
        finally {
            ids.forEach(id => this.busy.delete(id));
            this.changed();
        }
    }

    async updateAll() {
        if (!this.updates) {
            return;
        }
        try {
            if (this.updates.platform) {
                if (this.builds.isManaged()) {
                    await this.updatePlatform();
                }
                else {
                    vscode.window.showInformationMessage('Consulo: the plugin updates are for Consulo ' + this.updates.platform.version
                        + '. Update the installation "consulo.server.home" points to, then update the plugins.');
                }
                return;
            }
            const ids = this.updates.plugins.map(update => update.id);
            if (ids.length === 0) {
                return;
            }
            await this.updatePlugins(ids);
            this.askRestart('Updated ' + ids.length + (ids.length === 1 ? ' plugin.' : ' plugins.'));
        }
        catch (error) {
            vscode.window.showErrorMessage('Consulo: the update failed: ' + error.message);
        }
    }

    /**
     * Downloads the newer build into the storage of the extension, updates the plugins for it, and starts the server
     * from it: plugins of the running build may not load on the newer one, so they are updated together.
     */
    async updatePlatform() {
        const platform = this.updates.platform;
        this.updatingPlatform = true;
        this.changed();
        try {
            const directory = this.builds.stagingDirectory();
            const result = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Consulo: downloading ' + platform.name + ' ' + platform.version },
                () => this.request('consulo/updates/downloadPlatform', { version: platform.version, directory })
            );
            const ids = this.updates.plugins.map(update => update.id);
            if (ids.length > 0) {
                await this.updatePlugins(ids, platform.version);
            }
            const home = this.builds.adopt(directory, result.home);
            await this.builds.switchTo(home);
            this.log('switched to the build ' + result.version + ' in ' + home);
            this.updates.platform = undefined;
            this.restartRequired = true;
            this.changed();
            this.askRestart('Consulo ' + result.version + ' is downloaded.');
        }
        finally {
            this.updatingPlatform = false;
            this.changed();
        }
    }

    async askRestart(text) {
        const answer = await vscode.window.showInformationMessage(
            'Consulo: ' + text + ' Restart the server to apply the change.', 'Restart Now', 'Later'
        );
        if (answer === 'Restart Now') {
            this.restart();
        }
    }
}

// the filters of a search of the plugins page, which only the server can resolve: /tag:vcs, /extension:*.yaml
const FILTER_PATTERN = /(^|\s)\/[a-z]+:/;

function hasFilters(query) {
    return !!query && FILTER_PATTERN.test(query);
}

function prepare(plugin) {
    return Object.assign(plugin, {
        reason: plugin.loaded || plugin.pendingInstall || !plugin.status ? undefined : (REASONS[plugin.status] || plugin.status),
        iconLight: dataUri(plugin.iconLight),
        iconDark: dataUri(plugin.iconDark),
        summary: summary(plugin.description)
    });
}

function dataUri(base64) {
    if (!base64) {
        return undefined;
    }
    if (base64.startsWith('data:')) {
        return base64;
    }
    const bytes = Buffer.from(base64, 'base64');
    const isPng = bytes.length > 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    return 'data:' + (isPng ? 'image/png' : 'image/svg+xml') + ';base64,' + base64;
}

function summary(html) {
    if (!html) {
        return '';
    }
    const text = html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    return text.length > 200 ? text.substring(0, 200) + '…' : text;
}

function escapeHtml(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]);
}

function nonce() {
    return crypto.randomBytes(16).toString('base64');
}

function csp(scriptNonce) {
    return '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: https:; style-src \'unsafe-inline\'; '
        + 'script-src \'nonce-' + scriptNonce + '\';">';
}

const BASE_STYLE = `
body { padding: 0; margin: 0; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
.icon { width: 32px; height: 32px; flex: none; display: flex; align-items: center; justify-content: center; }
.icon img { max-width: 32px; max-height: 32px; }
.icon .light { display: none; }
body.vscode-light .icon .light, body.vscode-high-contrast-light .icon .light { display: inline; }
body.vscode-light .icon .dark, body.vscode-high-contrast-light .icon .dark { display: none; }
.placeholder { width: 28px; height: 28px; border-radius: 4px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
  display: flex; align-items: center; justify-content: center; font-weight: 600; }
.badge { display: inline-block; padding: 0 6px; border-radius: 9px; font-size: 0.85em; line-height: 16px; white-space: nowrap;
  background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
.badge.warning { background: var(--vscode-inputValidation-warningBackground); color: var(--vscode-foreground);
  border: 1px solid var(--vscode-inputValidation-warningBorder); }
.badge.info { background: var(--vscode-inputValidation-infoBackground); color: var(--vscode-foreground);
  border: 1px solid var(--vscode-inputValidation-infoBorder); }
.badge.muted { background: transparent; color: var(--vscode-descriptionForeground); border: 1px solid var(--vscode-panel-border); }
button.action { padding: 1px 8px; border: none; border-radius: 2px; cursor: pointer; font-size: 0.9em; white-space: nowrap;
  color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button.action:hover { background: var(--vscode-button-hoverBackground); }
button.action.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground);
  border: 1px solid var(--vscode-button-border, var(--vscode-panel-border)); }
button.action.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
button.action:disabled { opacity: 0.6; cursor: default; }
.banner { display: flex; align-items: center; gap: 8px; padding: 6px 12px; margin: 0 0 4px;
  background: var(--vscode-inputValidation-infoBackground); border-bottom: 1px solid var(--vscode-inputValidation-infoBorder); }
.banner span { flex: 1; }
`;

function listHtml(webview) {
    const scriptNonce = nonce();
    return `<!DOCTYPE html>
<html><head><meta charset="UTF-8">${csp(scriptNonce)}
<style>${BASE_STYLE}
.toolbar { position: sticky; top: 0; z-index: 1; padding: 8px 12px 6px; background: var(--vscode-sideBar-background); }
.tabs { display: flex; gap: 14px; margin-bottom: 8px; }
.tab { cursor: pointer; padding: 2px 0; color: var(--vscode-descriptionForeground); border: none; background: none;
  font: inherit; text-transform: uppercase; font-size: 0.85em; letter-spacing: 0.04em; border-bottom: 1px solid transparent; }
.tab.selected { color: var(--vscode-foreground); border-bottom-color: var(--vscode-focusBorder); }
#search { box-sizing: border-box; width: 100%; padding: 4px 6px; color: var(--vscode-input-foreground);
  background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; outline: none; }
#search:focus { border-color: var(--vscode-focusBorder); }
.filters { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.filter { padding: 1px 8px; border-radius: 10px; cursor: pointer; border: 1px solid var(--vscode-panel-border);
  color: var(--vscode-descriptionForeground); background: transparent; font-size: 0.9em; }
.filter.selected { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: var(--vscode-button-background); }
.filter .count { opacity: 0.8; margin-left: 4px; }
.searchBar { display: flex; align-items: center; gap: 6px; width: 100%; }
.searchBar span { flex: 1; }
.row { display: flex; gap: 10px; padding: 6px 12px; cursor: pointer; outline: none; }
.row:hover { background: var(--vscode-list-hoverBackground); }
.row:focus { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
.row.dim .name { opacity: 0.75; }
.body { min-width: 0; flex: 1; }
.line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.version { color: var(--vscode-descriptionForeground); font-size: 0.9em; white-space: nowrap; }
.summary { color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }
.footer { display: flex; align-items: center; gap: 6px; margin-top: 2px; min-width: 0; }
.vendor { flex: 1; color: var(--vscode-descriptionForeground); font-size: 0.9em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.empty { padding: 16px 12px; color: var(--vscode-descriptionForeground); }
.updatesHeader { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 4px 12px 8px; }
.updatesHeader .channel { flex-basis: 100%; color: var(--vscode-descriptionForeground); }
.updatesHeader a { color: var(--vscode-textLink-foreground); }
mark { background: var(--vscode-editor-findMatchHighlightBackground); color: inherit; }
</style></head>
<body>
<div id="banner"></div>
<div class="toolbar">
  <div class="tabs" id="tabs"></div>
  <input id="search" type="text" spellcheck="false">
  <div class="filters" id="filters"></div>
</div>
<div id="list"></div>
<script nonce="${scriptNonce}">
const vscode = acquireVsCodeApi();
const state = Object.assign({ query: '', filter: 'all', tab: 'installed' }, vscode.getState() || {});
const FILTER_PATTERN = /(^|\\s)\\/[a-z]+:/;
function hasFilters(query) { return !!query && FILTER_PATTERN.test(query); }
const FILTERS = [
  { id: 'all', label: 'All', test: p => true },
  { id: 'loaded', label: 'Loaded', test: p => p.loaded && !p.platform },
  { id: 'notLoaded', label: 'Not Loaded', test: p => !p.loaded },
  { id: 'platform', label: 'Platform', test: p => p.platform }
];
let data = { installed: [], available: [], busy: [] };
const banner = document.getElementById('banner');
const tabs = document.getElementById('tabs');
const search = document.getElementById('search');
const list = document.getElementById('list');
const filters = document.getElementById('filters');
search.value = state.query;

function escapeHtml(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function highlight(text, words) {
  let html = escapeHtml(text);
  for (const word of words) {
    if (word) {
      const pattern = new RegExp('(' + escapeHtml(word).replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + ')', 'gi');
      html = html.replace(pattern, '<mark>$1</mark>');
    }
  }
  return html;
}
function matches(plugin, words) {
  const haystack = [plugin.name, plugin.id, plugin.vendor, plugin.summary, plugin.version].join(' ').toLowerCase();
  return words.every(word => haystack.includes(word));
}
function icon(plugin) {
  if (plugin.iconLight || plugin.iconDark) {
    const light = plugin.iconLight || plugin.iconDark;
    const dark = plugin.iconDark || plugin.iconLight;
    return '<div class="icon"><img class="light" src="' + light + '"><img class="dark" src="' + dark + '"></div>';
  }
  return '<div class="icon"><div class="placeholder">' + escapeHtml((plugin.name || '?').charAt(0).toUpperCase()) + '</div></div>';
}
function isInstalled(id) {
  return data.installed.some(p => p.id === id && !p.pendingUninstall);
}
function badges(p, marketplace) {
  const result = [];
  if (marketplace) {
    if (p.downloads) result.push('<span class="version">' + p.downloads.toLocaleString() + ' ↓</span>');
  }
  else if (p.pendingInstall) result.push('<span class="badge info">Restart to load</span>');
  else if (p.pendingUninstall) result.push('<span class="badge info">Uninstalled · restart</span>');
  else if (p.pendingUpdateVersion) result.push('<span class="badge info">' + escapeHtml(p.pendingUpdateVersion) + ' · restart</span>');
  else if (!p.loaded) result.push('<span class="badge ' + (p.status === 'WRONG_PLATFORM' || p.status === 'DISABLED_BY_USER' ? 'muted' : 'warning') + '">' + escapeHtml(p.reason) + '</span>');
  if (p.experimental) result.push('<span class="badge muted">Experimental</span>');
  return result.join('');
}
function action(p, marketplace) {
  const busy = data.busy.includes(p.id);
  if (marketplace) {
    if (isInstalled(p.id)) return '<span class="badge muted">Installed</span>';
    if (!data.canInstall) return '';
    return '<button class="action" data-action="install" data-id="' + escapeHtml(p.id) + '"' + (busy ? ' disabled>Installing…' : '>Install') + '</button>';
  }
  if (p.platform || p.pendingUninstall || p.pendingInstall || !data.canUninstall) return '';
  return '<button class="action secondary" data-action="uninstall" data-id="' + escapeHtml(p.id) + '"' + (busy ? ' disabled>Uninstalling…' : '>Uninstall') + '</button>';
}
function render() {
  banner.innerHTML = data.restartRequired
    ? '<div class="banner"><span>Plugins changed. Restart the server to apply.</span><button class="action" data-action="restart">Restart</button></div>'
    : '';
  const marketplace = state.tab === 'marketplace' && data.canBrowse;
  const updatesTab = state.tab === 'updates' && data.canUpdate;
  const updateCount = data.updates ? data.updates.plugins.length + (data.updates.platform ? 1 : 0) : 0;
  tabs.innerHTML = '<button class="tab' + (marketplace || updatesTab ? '' : ' selected') + '" data-tab="installed">Installed</button>'
    + (data.canBrowse ? '<button class="tab' + (marketplace ? ' selected' : '') + '" data-tab="marketplace">Marketplace</button>' : '')
    + (data.canUpdate ? '<button class="tab' + (updatesTab ? ' selected' : '') + '" data-tab="updates">Updates'
      + (updateCount > 0 ? ' <span class="badge">' + updateCount + '</span>' : '') + '</button>' : '');
  search.style.display = updatesTab ? 'none' : '';
  if (updatesTab) {
    filters.innerHTML = '';
    renderUpdates();
    return;
  }
  search.placeholder = marketplace ? 'Search plugins in the repository' : 'Search installed plugins';
  const words = state.query.toLowerCase().split(/\\s+/).filter(Boolean);
  if (marketplace) {
    filters.innerHTML = '';
    if (data.loadingAvailable) { list.innerHTML = '<div class="empty">Loading the plugins of the repository…</div>'; return; }
    if (data.availableError) { list.innerHTML = '<div class="empty">The repository is not reachable: ' + escapeHtml(data.availableError) + '</div>'; return; }
    if (!data.availableLoaded) { list.innerHTML = '<div class="empty">Loading…</div>'; return; }
    if (hasFilters(state.query)) {
      const found = data.search && data.search.query === state.query ? data.search : undefined;
      if (!found || found.loading) { list.innerHTML = '<div class="empty">Searching…</div>'; return; }
      if (found.error) { list.innerHTML = '<div class="empty">The search failed: ' + escapeHtml(found.error) + '</div>'; return; }
      const shown = data.available.filter(p => found.ids.includes(p.id));
      const installable = shown.filter(p => !isInstalled(p.id));
      if (installable.length > 1 && data.canInstall) {
        filters.innerHTML = '<div class="searchBar"><span>' + shown.length + ' found</span><button class="action" data-action="installAll" data-id="'
          + escapeHtml(installable.map(p => p.id).join(',')) + '">Install All</button></div>';
      }
      renderRows(shown, [], true);
      return;
    }
    renderRows(data.available.filter(p => matches(p, words)), words, true);
    return;
  }
  const found = data.installed.filter(p => matches(p, words));
  filters.innerHTML = FILTERS.map(f => '<button class="filter' + (f.id === state.filter ? ' selected' : '') + '" data-filter="' + f.id + '">'
    + f.label + '<span class="count">' + found.filter(f.test).length + '</span></button>').join('');
  const filter = FILTERS.find(f => f.id === state.filter) || FILTERS[0];
  renderRows(found.filter(filter.test), words, false);
}
function renderUpdates() {
  const header = '<div class="updatesHeader">'
    + '<span class="channel">Channel: <b>' + escapeHtml(data.channel) + '</b> <a href="#" data-action="selectChannel">Change</a></span>'
    + '<button class="action secondary" data-action="checkUpdates"' + (data.checkingUpdates ? ' disabled>Checking…' : '>Check for Updates') + '</button>'
    + (data.updates && (data.updates.platform || data.updates.plugins.length > 0)
      ? '<button class="action" data-action="updateAll"' + (data.updatingPlatform || data.busy.length > 0 ? ' disabled' : '') + '>Update All</button>' : '')
    + '</div>';
  if (data.updatesError) { list.innerHTML = header + '<div class="empty">The check failed: ' + escapeHtml(data.updatesError) + '</div>'; return; }
  if (!data.updates) { list.innerHTML = header + '<div class="empty">' + (data.checkingUpdates ? 'Checking for updates…' : 'Not checked yet.') + '</div>'; return; }
  const rows = [];
  const platform = data.updates.platform;
  if (platform) {
    rows.push('<div class="row"><div class="icon"><div class="placeholder">C</div></div><div class="body">'
      + '<div class="line"><span class="name">' + escapeHtml(platform.name) + '</span><span class="version">' + escapeHtml(platform.currentVersion)
      + ' → ' + escapeHtml(platform.version) + '</span></div>'
      + '<div class="summary">' + (data.managedBuild ? 'A newer build of the server; the plugins are updated with it.'
        : 'A newer build of the server. "consulo.server.home" is set, so update that installation yourself.') + '</div>'
      + '<div class="footer"><span class="vendor"></span>' + (data.managedBuild
        ? '<button class="action" data-action="updateAll"' + (data.updatingPlatform ? ' disabled>Updating…' : '>Update') + '</button>' : '')
      + '</div></div></div>');
  }
  for (const p of data.updates.plugins) {
    const busy = data.busy.includes(p.id);
    rows.push('<div class="row" tabindex="0" data-id="' + escapeHtml(p.id) + '">' + icon(p) + '<div class="body">'
      + '<div class="line"><span class="name">' + escapeHtml(p.name) + '</span><span class="version">'
      + (p.currentVersion ? escapeHtml(p.currentVersion) + ' → ' : 'new · ') + escapeHtml(p.version || '') + '</span></div>'
      + '<div class="footer"><span class="vendor">' + escapeHtml(p.id) + '</span>'
      + (platform ? '' : '<button class="action" data-action="update" data-id="' + escapeHtml(p.id) + '"' + (busy ? ' disabled>Updating…' : '>Update') + '</button>')
      + '</div></div></div>');
  }
  list.innerHTML = header + (rows.length > 0 ? rows.join('') : '<div class="empty">Everything is up to date.</div>');
}
function renderRows(shown, words, marketplace) {
  if (shown.length === 0) {
    list.innerHTML = '<div class="empty">No plugins match.</div>';
    return;
  }
  list.innerHTML = shown.slice(0, 300).map(p => '<div class="row' + (marketplace || p.loaded ? '' : ' dim') + '" tabindex="0" data-id="' + escapeHtml(p.id) + '">' + icon(p)
    + '<div class="body"><div class="line"><span class="name">' + highlight(p.name, words) + '</span>'
    + (p.version ? '<span class="version">' + escapeHtml(p.version) + '</span>' : '') + badges(p, marketplace) + '</div>'
    + (p.summary ? '<div class="summary" title="' + escapeHtml(p.summary) + '">' + highlight(p.summary, words) + '</div>' : '')
    + '<div class="footer"><span class="vendor">' + highlight(p.vendor || p.id, words) + '</span>' + action(p, marketplace) + '</div></div></div>').join('');
}
function save() { vscode.setState(state); }
let searchTimer;
// a query with filters is resolved by the server, a little after the typing stops
function requestSearch() {
  clearTimeout(searchTimer);
  if (state.tab === 'marketplace' && FILTER_PATTERN.test(state.query)) {
    searchTimer = setTimeout(() => vscode.postMessage({ type: 'search', query: state.query }), 300);
  }
}
search.addEventListener('input', () => { state.query = search.value; save(); render(); requestSearch(); });
search.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown') { const first = list.querySelector('.row'); if (first) { first.focus(); event.preventDefault(); } }
  if (event.key === 'Escape') { search.value = ''; state.query = ''; save(); render(); }
});
document.addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (button) {
    event.stopPropagation();
    if (!button.disabled) vscode.postMessage({ type: button.dataset.action, id: button.dataset.id });
    return;
  }
  const tab = event.target.closest('.tab');
  if (tab) {
    state.tab = tab.dataset.tab; save(); render();
    if (state.tab === 'marketplace') { vscode.postMessage({ type: 'marketplace' }); requestSearch(); }
    return;
  }
  const filter = event.target.closest('.filter');
  if (filter) { state.filter = filter.dataset.filter; save(); render(); return; }
  const row = event.target.closest('.row');
  if (row) { vscode.postMessage({ type: 'open', id: row.dataset.id }); }
});
list.addEventListener('keydown', event => {
  const row = event.target.closest('.row');
  if (!row) return;
  if (event.key === 'Enter') { vscode.postMessage({ type: 'open', id: row.dataset.id }); }
  else if (event.key === 'ArrowDown' && row.nextElementSibling) { row.nextElementSibling.focus(); event.preventDefault(); }
  else if (event.key === 'ArrowUp') { (row.previousElementSibling || search).focus(); event.preventDefault(); }
});
window.addEventListener('message', event => {
  const message = event.data;
  if (message.type === 'plugins') { data = message; render(); }
  else if (message.type === 'showTab') { state.tab = message.tab; save(); render(); }
  else if (message.type === 'setQuery') { state.tab = 'marketplace'; state.query = message.query; search.value = message.query; save(); render(); }
  else if (message.type === 'focusSearch') { search.focus(); search.select(); }
});
render();
vscode.postMessage({ type: 'ready' });
if (state.tab === 'marketplace') { vscode.postMessage({ type: 'marketplace' }); requestSearch(); }
</script>
</body></html>`;
}

function detailsHtml(webview, plugin, view) {
    const scriptNonce = nonce();
    const iconHtml = plugin.iconLight || plugin.iconDark
        ? '<div class="icon big"><img class="light" src="' + (plugin.iconLight || plugin.iconDark) + '"><img class="dark" src="' + (plugin.iconDark || plugin.iconLight) + '"></div>'
        : '<div class="icon big"><div class="placeholder">' + escapeHtml(plugin.name.charAt(0).toUpperCase()) + '</div></div>';
    const dependency = id => {
        const target = view.find(id);
        const installed = view.isInstalled(id);
        if (!target) {
            return '<li>' + escapeHtml(id) + ' <span class="badge warning">Not installed</span></li>';
        }
        return '<li><a href="#" data-id="' + escapeHtml(id) + '">' + escapeHtml(target.name) + '</a>'
            + (!installed ? ' <span class="badge muted">Not installed</span>' : (target.loaded || target.pendingInstall ? '' : ' <span class="badge warning">Not loaded</span>'))
            + '</li>';
    };
    const dependents = view.installed.filter(other => other.dependencies.includes(plugin.id) || other.optionalDependencies.includes(plugin.id));
    const section = (title, items) => items.length === 0 ? '' : '<h3>' + title + '</h3><ul>' + items.join('') + '</ul>';
    const installedPlugin = view.installed.find(other => other.id === plugin.id);
    const busy = view.busy.has(plugin.id);
    let status = '';
    let button = '';
    if (!installedPlugin || installedPlugin.pendingUninstall) {
        status = installedPlugin ? '<span class="badge info">Uninstalled · restart to apply</span>' : '';
        if (!installedPlugin && view.canInstall) {
            button = '<button class="action" data-action="install" data-id="' + escapeHtml(plugin.id) + '"' + (busy ? ' disabled>Installing…' : '>Install') + '</button>';
        }
    }
    else if (installedPlugin.pendingInstall) {
        status = '<span class="badge info">Installed · restart to load</span>';
    }
    else {
        status = installedPlugin.loaded
            ? '<span class="badge">Loaded</span>'
            : '<span class="badge ' + (installedPlugin.status === 'WRONG_PLATFORM' || installedPlugin.status === 'DISABLED_BY_USER' ? 'muted' : 'warning') + '">'
                + escapeHtml(installedPlugin.reason) + '</span>';
        if (!installedPlugin.platform && view.canUninstall) {
            button = '<button class="action secondary" data-action="uninstall" data-id="' + escapeHtml(plugin.id) + '"' + (busy ? ' disabled>Uninstalling…' : '>Uninstall') + '</button>';
        }
    }
    const restartBanner = view.restartRequired
        ? '<div class="banner"><span>Plugins changed. Restart the server to apply.</span><button class="action" data-action="restart">Restart</button></div>'
        : '';
    return `<!DOCTYPE html>
<html><head><meta charset="UTF-8">${csp(scriptNonce)}
<style>${BASE_STYLE}
.page { padding: 20px 28px; }
.header { display: flex; gap: 18px; align-items: center; }
.icon.big, .icon.big img { width: 96px; height: 96px; max-width: 96px; max-height: 96px; }
.icon.big .placeholder { width: 80px; height: 80px; font-size: 40px; border-radius: 10px; }
h1 { margin: 0; font-size: 1.8em; font-weight: 600; }
.meta { margin-top: 6px; color: var(--vscode-descriptionForeground); display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.meta code { font-family: var(--vscode-editor-font-family); }
.buttons { margin-top: 10px; }
.buttons button.action { font-size: 1em; padding: 3px 14px; }
.columns { display: flex; gap: 32px; margin-top: 20px; border-top: 1px solid var(--vscode-panel-border); padding-top: 12px; }
.description { flex: 1; min-width: 0; line-height: 1.5; }
.side { width: 240px; flex: none; }
.side h3 { font-size: 1em; margin: 12px 0 6px; }
.side ul { list-style: none; padding: 0; margin: 0; }
.side li { margin: 3px 0; }
a { color: var(--vscode-textLink-foreground); }
</style></head>
<body>
${restartBanner}
<div class="page">
<div class="header">${iconHtml}
  <div>
    <h1>${escapeHtml(plugin.name)}</h1>
    <div class="meta">
      ${plugin.vendor ? '<span>' + escapeHtml(plugin.vendor) + '</span>' : ''}
      ${plugin.version ? '<span>' + escapeHtml(plugin.version) + '</span>' : ''}
      ${plugin.downloads ? '<span>' + plugin.downloads.toLocaleString() + ' downloads</span>' : ''}
      <code>${escapeHtml(plugin.id)}</code>
      ${status}
      ${plugin.platform ? '<span class="badge muted">Platform</span>' : ''}
      ${plugin.experimental ? '<span class="badge muted">Experimental</span>' : ''}
    </div>
    <div class="buttons">${button}</div>
  </div>
</div>
<div class="columns">
  <div class="description">${plugin.description || '<p>No description.</p>'}</div>
  <div class="side">
    ${section('Depends on', plugin.dependencies.map(dependency))}
    ${section('Optionally uses', plugin.optionalDependencies.map(dependency))}
    ${section('Used by', dependents.map(other => dependency(other.id)))}
  </div>
</div>
</div>
<script nonce="${scriptNonce}">
const vscode = acquireVsCodeApi();
document.addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (button) { if (!button.disabled) vscode.postMessage({ type: button.dataset.action, id: button.dataset.id }); return; }
  const link = event.target.closest('a[data-id]');
  if (link) { event.preventDefault(); vscode.postMessage({ type: 'open', id: link.dataset.id }); }
});
</script>
</body></html>`;
}

/**
 * Picks the channel the server, its plugins and their updates come from; the setting tells the server.
 */
async function selectChannel() {
    const picked = await channels.pickChannel({
        current: channels.currentChannel(),
        placeHolder: 'The channel the server, its plugins and their updates come from'
    });
    if (picked) {
        await channels.setChannel(picked);
    }
}

function register(context, request, log, restart, methods, builds) {
    const view = new PluginsView(context, request, log, restart, methods, builds);
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(VIEW_ID, view));
    context.subscriptions.push(vscode.commands.registerCommand(REFRESH_COMMAND, () => view.load(true)));
    context.subscriptions.push(vscode.commands.registerCommand(SEARCH_COMMAND, () => view.focusSearch()));
    context.subscriptions.push(vscode.commands.registerCommand(RESTART_COMMAND, () => restart()));
    vscode.commands.executeCommand('setContext', 'consulo.pluginsAvailable', true);
    context.subscriptions.push(vscode.commands.registerCommand(SELECT_CHANNEL_COMMAND, selectChannel));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('consulo.server.channel')) {
            view.updates = undefined;
            view.available = undefined;
            view.changed();
        }
    }));
    context.subscriptions.push(vscode.commands.registerCommand(CHECK_UPDATES_COMMAND, async () => {
        view.showTab('updates');
        await view.checkUpdates(true, false);
    }));
    view.load(false).then(() => {
        const lastCheck = context.globalState.get(LAST_CHECK_KEY, 0);
        if (Date.now() - lastCheck >= CHECK_INTERVAL) {
            view.checkUpdates(false, true);
        }
    });
    return view;
}

module.exports = { register };
