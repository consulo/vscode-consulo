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
 * The text an inlay shows for a marker, by the kind its icon tells: the editor draws no icons in a line, and the gutter,
 * where the icon is, gives no hover and no clicks.
 */
function glyphOf(iconKey) {
    const key = iconKey.toLowerCase();
    if (/overriding|implementing/.test(key)) {
        return '\u2191';
    }
    if (/overriden|overridden|implemented/.test(key)) {
        return '\u2193';
    }
    if (/recursive/.test(key)) {
        return '\u21bb';
    }
    if (/annotation/.test(key)) {
        return '@';
    }
    if (/siblinginherited/.test(key)) {
        return '\u2194';
    }
    return '\u25c6';
}

/**
 * Run markers are not repeated as inlays: the lenses and the Testing view run what they run.
 */
function isRunMarker(iconKey) {
    return /(^|[@./])(run|rerun|runsuccess|runfailed|runerror|test[a-z]*)$/i.test(iconKey) || /executionicongroup/i.test(iconKey);
}

/**
 * The gutter icons of Consulo - overrides, implementations, runs, recursion: the server tells the line markers its
 * analysis left on a document. The gutter of the editor gives no hover and no clicks, so a marker is drawn in the line,
 * its icon before the element it belongs to, with an inlay there which carries its tooltip as hover and navigates on a
 * click as the icon does. Only the run markers stay in the gutter: the lenses and the Testing view run what they run.
 */
class LineMarkers {
    constructor(request, log, isOurs) {
        this.request = request;
        this.log = log;
        this.isOurs = isOurs;
        // a decoration type draws one icon, so there is one per icon key
        this.types = new Map();
        this.pending = new Map();
        // the markers of the documents, for the inlays
        this.markers = new Map();
        // the icon of a marker drawn in the line too, before its element: an inlay itself can show text only
        this.inlineTypes = new Map();
        this.inlaysChanged = new vscode.EventEmitter();
    }

    provideInlayHints(document, range) {
        const markers = this.markers.get(document.uri.toString()) || [];
        const uri = document.uri.toString();
        const hints = [];
        for (const marker of markers) {
            if (marker.line < range.start.line || marker.line > range.end.line || isRunMarker(marker.icon)) {
                continue;
            }
            // the icon is drawn by the inline decoration at the same place; the inlay, nearly empty, carries its hover and click
            const part = new vscode.InlayHintLabelPart(this.inlineTypes.has(marker.icon) ? '\u200b' : glyphOf(marker.icon));
            if (marker.tooltip) {
                part.tooltip = toMarkdown(marker.tooltip);
            }
            if (marker.navigable) {
                part.command = {
                    title: marker.tooltip || 'Navigate',
                    command: 'consulo.lineMarkerNavigate',
                    arguments: [uri, marker.line, marker.character]
                };
            }
            const hint = new vscode.InlayHint(new vscode.Position(marker.line, marker.character), [part]);
            hint.paddingRight = !this.inlineTypes.has(marker.icon);
            hints.push(hint);
        }
        return hints;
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

    inlineTypeFor(key) {
        let type = this.inlineTypes.get(key);
        if (type) {
            return type;
        }
        const icon = icons.get(key);
        if (!icon) {
            return undefined;
        }
        // the editor takes no alignment for an attachment: it goes in with the CSS of its text decoration. The icons of
        // overrides and implementations carry an arrow at their bottom right, so the main icon of theirs, not the whole
        // picture, is centred on the line
        const badged = /overrid|implement|siblinginherited/i.test(key);
        const attachment = {
            width: '14px',
            height: '14px',
            margin: '0 3px 0 2px',
            textDecoration: 'none; vertical-align: middle; position: relative; top: ' + (badged ? '1px' : '0')
        };
        type = vscode.window.createTextEditorDecorationType({
            before: { ...attachment, contentIconPath: icon.dark },
            light: { before: { ...attachment, contentIconPath: icon.light } },
            dark: { before: { ...attachment, contentIconPath: icon.dark } }
        });
        this.inlineTypes.set(key, type);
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
        this.markers.set(document.uri.toString(), markers);
        this.inlaysChanged.fire();

        const byKey = new Map();
        for (const marker of markers) {
            // a marker drawn in the line is not repeated in the gutter: only the run markers stay there
            if (marker.line >= document.lineCount || !isRunMarker(marker.icon) || !this.typeFor(marker.icon)) {
                continue;
            }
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

        const inlineByKey = new Map();
        for (const marker of markers) {
            if (marker.line >= document.lineCount || isRunMarker(marker.icon) || !this.inlineTypeFor(marker.icon)) {
                continue;
            }
            const at = new vscode.Position(marker.line, marker.character);
            const list = inlineByKey.get(marker.icon) || [];
            list.push({ range: new vscode.Range(at, at) });
            inlineByKey.set(marker.icon, list);
        }
        for (const [key, type] of this.inlineTypes) {
            editor.setDecorations(type, inlineByKey.get(key) || []);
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
        this.inlaysChanged.dispose();
        for (const type of this.inlineTypes.values()) {
            type.dispose();
        }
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
function register(context, request, log, isOurs, selector) {
    const lineMarkers = new LineMarkers(request, log, isOurs);
    context.subscriptions.push(lineMarkers);
    context.subscriptions.push(vscode.languages.registerInlayHintsProvider(selector, {
        onDidChangeInlayHints: lineMarkers.inlaysChanged.event,
        provideInlayHints: (document, range) => lineMarkers.provideInlayHints(document, range)
    }));
    context.subscriptions.push(vscode.commands.registerCommand('consulo.lineMarkerNavigate', async (uri, line, character) => {
        try {
            const navigated = await request('consulo/lineMarkers/navigate', { textDocument: { uri }, line, character });
            log('lineMarkers/navigate ' + uri.split('/').pop() + ' ' + line + ':' + character + ' -> ' + navigated);
        }
        catch (error) {
            log('lineMarkers/navigate: ' + error.message);
        }
    }));
    context.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(() => lineMarkers.refreshVisible()));
    lineMarkers.refreshVisible();
    return () => lineMarkers.refreshVisible();
}

module.exports = { register };
