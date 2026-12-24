/**
 * The size a dialog of the server opens with when it does not tell its own: what its component tree takes in the page of
 * a window - the editor font, the paddings and gaps of webview/ui.css - kept within what a dialog is. The window of the
 * editor cannot be resized from an extension once open, so the estimate is all there is.
 */

// the average width of a character and the height of a line of the editor font, at its default size
const CHAR_WIDTH = 7;
const LINE_HEIGHT = 18;
// a button or an input: a line with its padding and border
const CONTROL_HEIGHT = 26;
const ITEM_HEIGHT = 22;
// the rows a list shows before it scrolls
const VISIBLE_ITEMS = 12;
const MIN_ITEMS = 5;
// an html text wraps at this width
const HTML_WIDTH = 600;
// the room of the details a row of a table may open
const DETAILS_HEIGHT = 120;
const TEXT_AREA = { width: 420, height: 5 * LINE_HEIGHT + 10 };

const COLUMN_GAP = 6;
const ROW_GAP = 4;
const DOCK_GAP = 4;
const GRID_COLUMN_GAP = 10;
const GRID_ROW_GAP = 6;

// the page around the content: the padding of #root, and the title bar of the window
const PAGE_WIDTH = 24 + 8;
const PAGE_HEIGHT = 8 + 16 + 32;

const MIN_SIZE = { width: 380, height: 150 };
const MAX_SIZE = { width: 1000, height: 760 };

const NONE = { width: 0, height: 0 };

function textWidth(text) {
    return (text || '').length * CHAR_WIDTH;
}

function iconWidth(icon) {
    return icon ? 20 : 0;
}

function segmentsText(item) {
    return (item.segments || []).map(segment => segment.text || '').join('');
}

function stack(sizes, gap) {
    const present = sizes.filter(size => size.width > 0 || size.height > 0);
    return {
        width: Math.max(0, ...present.map(size => size.width)),
        height: present.reduce((sum, size) => sum + size.height, 0) + gap * Math.max(0, present.length - 1)
    };
}

function line(sizes, gap) {
    const present = sizes.filter(size => size.width > 0 || size.height > 0);
    return {
        width: present.reduce((sum, size) => sum + size.width, 0) + gap * Math.max(0, present.length - 1),
        height: Math.max(0, ...present.map(size => size.height))
    };
}

function html(source) {
    const text = (source || '')
        .replace(/<(br|\/p|\/li|\/div|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&[a-z]+;|&#[0-9]+;/gi, 'x');
    let width = 0;
    let lines = 0;
    for (const part of text.split('\n')) {
        const trimmed = part.trim();
        if (!trimmed) {
            continue;
        }
        const partWidth = textWidth(trimmed);
        width = Math.max(width, Math.min(partWidth, HTML_WIDTH));
        lines += Math.max(1, Math.ceil(partWidth / HTML_WIDTH));
    }
    return { width, height: lines * LINE_HEIGHT + 4 };
}

function tree(node) {
    let count = 0;
    let width = 0;
    const visit = (items, depth) => {
        for (const item of items || []) {
            count++;
            width = Math.max(width, 4 + depth * 16 + 16 + iconWidth(item.icon) + textWidth(segmentsText(item)) + 8);
            if (item.expanded) {
                visit(item.children, depth + 1);
            }
        }
    };
    visit(node.children, 0);
    const rows = Math.min(Math.max(count, MIN_ITEMS), VISIBLE_ITEMS);
    return { width: Math.max(width, 240), height: rows * ITEM_HEIGHT + 2 };
}

function table(node) {
    const widths = (node.headers || []).map(header => textWidth(header) + 12);
    const rows = node.rows || [];
    for (const row of rows) {
        (row.cells || []).forEach((cell, index) => {
            widths[index] = Math.max(widths[index] || 0, iconWidth(cell.icon) + textWidth(segmentsText(cell)) + 12);
        });
    }
    const visible = Math.min(Math.max(rows.length, MIN_ITEMS), VISIBLE_ITEMS) + (node.headers ? 1 : 0);
    // an open row does not make the window grow, which cannot be resized once open: the room is there from the start
    return {
        width: Math.max(widths.reduce((sum, width) => sum + width, 0), node.expandable ? 560 : 240),
        height: visible * ITEM_HEIGHT + 2 + (node.expandable ? DETAILS_HEIGHT : 0)
    };
}

function grid(node) {
    const columns = [];
    const rows = [];
    for (const cell of node.children || []) {
        const size = measure(cell);
        columns[cell.column] = Math.max(columns[cell.column] || 0, size.width);
        rows[cell.row] = Math.max(rows[cell.row] || 0, size.height);
    }
    const sum = (values, gap) => {
        const present = values.filter(value => value !== undefined);
        return present.reduce((total, value) => total + value, 0) + gap * Math.max(0, present.length - 1);
    };
    return { width: sum(columns, GRID_COLUMN_GAP), height: sum(rows, GRID_ROW_GAP) };
}

function measure(node) {
    if (!node) {
        return NONE;
    }
    switch (node.type) {
        case 'text':
            return { width: iconWidth(node.icon) + textWidth(node.text), height: LINE_HEIGHT };
        case 'link':
            return { width: textWidth(node.text), height: LINE_HEIGHT };
        case 'html':
            return html(node.html);
        case 'button':
        case 'toggle':
            return node.text
                ? { width: iconWidth(node.icon) + textWidth(node.text) + 26, height: CONTROL_HEIGHT }
                : { width: 22, height: 22 };
        case 'message':
            return html(node.html || node.text);
        case 'select':
            return { width: Math.max(80, ...(node.options || []).map(textWidth)) + 28, height: CONTROL_HEIGHT };
        case 'textarea':
            return TEXT_AREA;
        case 'radio':
        case 'checkbox':
            return { width: textWidth(node.text) + 22, height: LINE_HEIGHT + 2 };
        case 'input':
            return { width: 220 + (node.extensions || []).length * 24, height: CONTROL_HEIGHT };
        case 'separator':
            return { width: 1, height: 1 };
        case 'row':
            return line((node.children || []).map(measure), ROW_GAP);
        case 'column':
            return stack((node.children || []).map(measure), COLUMN_GAP);
        case 'group': {
            const content = stack((node.children || []).map(measure), COLUMN_GAP);
            return { width: Math.max(content.width, textWidth(node.text)), height: content.height + LINE_HEIGHT + 10 };
        }
        case 'scroll': {
            const content = stack((node.children || []).map(measure), 0);
            return { width: content.width + 12, height: Math.min(content.height, VISIBLE_ITEMS * ITEM_HEIGHT) };
        }
        case 'dock': {
            const middle = line([measure(node.left), measure(node.center), measure(node.right)], DOCK_GAP);
            return stack([measure(node.top), middle, measure(node.bottom)], DOCK_GAP);
        }
        case 'split': {
            const both = line([measure(node.first), measure(node.second)], 21);
            return { width: Math.max(both.width, 560), height: Math.max(both.height, 300) };
        }
        case 'grid':
            return grid(node);
        case 'tabs': {
            const tabs = node.tabs || [];
            const headers = tabs.reduce((sum, tab) => sum + textWidth(tab.title) + 22, 0);
            const selected = tabs.find(tab => tab.selected);
            const content = measure(selected && selected.content);
            return { width: Math.max(headers, content.width), height: 30 + 6 + content.height };
        }
        case 'tree':
            return tree(node);
        case 'table':
            return table(node);
        default:
            return { width: textWidth(node.text || node.type), height: LINE_HEIGHT };
    }
}

/**
 * @return the outer size of the window of a dialog with this component tree
 */
function estimate(root) {
    const content = measure(root);
    return {
        width: Math.round(Math.min(Math.max(content.width + PAGE_WIDTH, MIN_SIZE.width), MAX_SIZE.width)),
        height: Math.round(Math.min(Math.max(content.height + PAGE_HEIGHT, MIN_SIZE.height), MAX_SIZE.height))
    };
}

module.exports = { estimate };
