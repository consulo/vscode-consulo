const vscode = require('vscode');
const icons = require('./icons');

/**
 * The lines of the tooltip as paragraphs, the text itself escaped.
 */
function toMarkdown(text) {
    const markdown = new vscode.MarkdownString();
    text.split('\n').forEach((line, index) => {
        if (index > 0) {
            markdown.appendMarkdown('\n\n');
        }
        markdown.appendText(line);
    });
    return markdown;
}

/**
 * The gutter icons of Consulo - overrides, implementations, runs, recursion: the server tells the line markers its
 * analysis left on a document, they are drawn in the gutter with their tooltip as hover. The editor gives no clicks on
 * the gutter, so they only tell.
 */
class LineMarkers {
    constructor(request, log, isOurs) {
        this.request = request;
        this.log = log;
        this.isOurs = isOurs;
        // a decoration type draws one icon, so there is one per icon key
        this.types = new Map();
        this.pending = new Map();
    }

    typeFor(key) {
        let type = this.types.get(key);
        if (type) {
            return type;
        }
        const icon = icons.get(key);
        if (!icon) {
            return undefined;
        }
        type = vscode.window.createTextEditorDecorationType({
            gutterIconPath: icon.light,
            gutterIconSize: 'contain',
            light: { gutterIconPath: icon.light },
            dark: { gutterIconPath: icon.dark }
        });
        this.types.set(key, type);
        return type;
    }

    async refresh(editor) {
        const document = editor.document;
        if (!this.isOurs(document)) {
            return;
        }

        let markers;
        try {
            markers = await this.request('consulo/lineMarkers', { textDocument: { uri: document.uri.toString() } }) || [];
        }
        catch (error) {
            this.log('lineMarkers: ' + error.message);
            return;
        }
        await icons.resolve(markers.map(marker => marker.icon), this.request);

        const byKey = new Map();
        for (const marker of markers) {
            if (marker.line >= document.lineCount || !this.typeFor(marker.icon)) {
                continue;
            }
            // the editor shows the hover of a decoration over its text only, the gutter has none: the line is the range
            const line = document.lineAt(marker.line);
            const options = {
                range: new vscode.Range(marker.line, line.firstNonWhitespaceCharacterIndex, marker.line, line.text.length),
                hoverMessage: marker.tooltip ? toMarkdown(marker.tooltip) : undefined
            };
            const list = byKey.get(marker.icon) || [];
            list.push(options);
            byKey.set(marker.icon, list);
        }

        for (const [key, type] of this.types) {
            editor.setDecorations(type, byKey.get(key) || []);
        }
        this.log('lineMarkers ' + document.uri.path.split('/').pop() + ' -> ' + markers.length);
    }

    /**
     * Refreshes the visible editors, a little later and once for a burst of calls.
     */
    refreshVisible() {
        for (const editor of vscode.window.visibleTextEditors) {
            const key = editor.document.uri.toString();
            clearTimeout(this.pending.get(key));
            this.pending.set(key, setTimeout(() => {
                this.pending.delete(key);
                this.refresh(editor);
            }, 300));
        }
    }

    dispose() {
        for (const timer of this.pending.values()) {
            clearTimeout(timer);
        }
        for (const type of this.types.values()) {
            type.dispose();
        }
        this.types.clear();
    }
}

/**
 * @returns what refreshes the markers, called when the analysis of the server finished
 */
function register(context, request, log, isOurs) {
    const lineMarkers = new LineMarkers(request, log, isOurs);
    context.subscriptions.push(lineMarkers);
    context.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(() => lineMarkers.refreshVisible()));
    lineMarkers.refreshVisible();
    return () => lineMarkers.refreshVisible();
}

module.exports = { register };
