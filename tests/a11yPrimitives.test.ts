import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseSync } from 'vite';
import {
    pushOverlay,
    removeOverlay,
    isTopOverlay,
    getOverlayStackSize,
} from '../hooks/useOverlayDialog.ts';
import { getNextTabIndex } from '../utils/tabNavigation.ts';

function walkTsx(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkTsx(full));
        else if (full.endsWith('.tsx')) out.push(full);
    }
    return out;
}

interface SyntaxNode {
    type: string;
    start: number;
    end: number;
    [key: string]: unknown;
}

const isNode = (v: unknown): v is SyntaxNode =>
    typeof v === 'object' && v !== null && typeof (v as SyntaxNode).type === 'string';

/** Calls `visit` for every JSX element in every component. */
function eachJsxElement(visit: (el: SyntaxNode, src: string, where: string) => void) {
    for (const file of walkTsx('components')) {
        const src = fs.readFileSync(file, 'utf8');
        const { program, errors } = parseSync(file, src);
        assert.equal(errors.length, 0, `${file} should parse`);
        const walk = (value: unknown): void => {
            if (Array.isArray(value)) return value.forEach(walk);
            if (!isNode(value)) return;
            if (value.type === 'JSXElement') {
                visit(value, src, `${file}:${src.slice(0, value.start).split('\n').length}`);
            }
            Object.values(value).forEach(walk);
        };
        walk(program);
    }
}

const opening = (el: SyntaxNode) => el.openingElement as SyntaxNode;
const childrenOf = (el: SyntaxNode) => el.children as SyntaxNode[];

function tagOf(el: SyntaxNode, src: string): string {
    const name = opening(el).name as SyntaxNode;
    return src.slice(name.start, name.end);
}

function getJsxAttr(el: SyntaxNode, name: string): SyntaxNode | undefined {
    return (opening(el).attributes as SyntaxNode[]).find(
        a => a.type === 'JSXAttribute' && (a.name as SyntaxNode).name === name,
    );
}

describe('useOverlayDialog stack management', () => {
    it('tracks topmost overlay across stacked dialogs and cleans up on remove', () => {
        const baseSize = getOverlayStackSize();
        const first = Symbol('first');
        const second = Symbol('second');

        pushOverlay(first);
        assert.equal(isTopOverlay(first), true);
        assert.equal(getOverlayStackSize(), baseSize + 1);

        pushOverlay(second);
        assert.equal(isTopOverlay(first), false);
        assert.equal(isTopOverlay(second), true);
        assert.equal(getOverlayStackSize(), baseSize + 2);

        removeOverlay(second);
        assert.equal(isTopOverlay(first), true);
        assert.equal(getOverlayStackSize(), baseSize + 1);

        removeOverlay(first);
        assert.equal(isTopOverlay(first), false);
        assert.equal(getOverlayStackSize(), baseSize);
    });
});

describe('TabBar keyboard navigation', () => {
    it('moves across tabs with ArrowRight/ArrowLeft wrap-around and Home/End', () => {
        assert.equal(getNextTabIndex(0, 'ArrowRight', 3), 1);
        assert.equal(getNextTabIndex(2, 'ArrowRight', 3), 0);
        assert.equal(getNextTabIndex(0, 'ArrowLeft', 3), 2);
        assert.equal(getNextTabIndex(2, 'ArrowLeft', 3), 1);
        assert.equal(getNextTabIndex(1, 'Home', 3), 0);
        assert.equal(getNextTabIndex(0, 'End', 3), 2);
        assert.equal(getNextTabIndex(1, 'Enter', 3), null);
        assert.equal(getNextTabIndex(0, 'ArrowRight', 0), null);
    });
});

describe('Accessibility AST & contract invariants', () => {
    it('has zero unlabeled icon-only buttons in components/', () => {
        const unlabeled: string[] = [];
        let buttons = 0;

        eachJsxElement((el, src, where) => {
            if (tagOf(el, src) !== 'button') return;
            buttons += 1;
            if (getJsxAttr(el, 'aria-label') || getJsxAttr(el, 'aria-labelledby')) return;
            const hasAccessibleChild = childrenOf(el).some((c) => {
                if (c.type === 'JSXText') {
                    const t = src.slice(c.start, c.end).trim();
                    return t.length > 0 && !/^[✕×xX+−\-\u{1F000}-\u{1FFFF}]+$/u.test(t);
                }
                if (c.type === 'JSXExpressionContainer') {
                    return (c.expression as SyntaxNode).type !== 'JSXEmptyExpression';
                }
                if (c.type !== 'JSXElement') return false;
                const tag = tagOf(c, src);
                return !tag.startsWith('Icon') && tag !== 'svg';
            });
            if (!hasAccessibleChild) unlabeled.push(where);
        });

        assert.ok(buttons > 100, 'Expected the walk to reach the buttons');
        assert.deepEqual(unlabeled, [], `Found unlabeled icon-only buttons: ${unlabeled.join(', ')}`);
    });

    it('has zero keyboard-unreachable non-semantic click containers in components/', () => {
        const unreachable: string[] = [];

        eachJsxElement((el, src, where) => {
            const tag = tagOf(el, src);
            if (!['div', 'li', 'tr', 'span', 'article', 'section'].includes(tag)) return;
            const classAttr = getJsxAttr(el, 'className');
            const isModalBackdrop = !!classAttr && src.slice(classAttr.start, classAttr.end).includes('modal-overlay');
            const hasChildren = childrenOf(el).some(
                (c) => c.type !== 'JSXText' || src.slice(c.start, c.end).trim().length > 0,
            );
            if (
                getJsxAttr(el, 'onClick') &&
                !getJsxAttr(el, 'onKeyDown') &&
                !getJsxAttr(el, 'onKeyUp') &&
                hasChildren &&
                !isModalBackdrop
            ) {
                unreachable.push(`${where} <${tag}>`);
            }
        });

        assert.deepEqual(unreachable, [], `Found keyboard-unreachable click containers: ${unreachable.join(', ')}`);
    });

    it('wires all 7 custom overlays and Modal onto useOverlayDialog', () => {
        const overlayFiles = [
            'components/Modal.tsx',
            'components/Sidebar.tsx',
            'components/BottomNav.tsx',
            'components/NotificationCenter.tsx',
            'components/AiChatPanel.tsx',
            'components/mobile/MobileModelPickerSheet.tsx',
            'components/BarcodeScanner.tsx',
            'components/sales/ShortcutsCheatsheet.tsx',
        ];
        for (const file of overlayFiles) {
            const content = fs.readFileSync(file, 'utf8');
            assert.match(content, /useOverlayDialog/, `${file} should use useOverlayDialog`);
        }

        const sidebar = fs.readFileSync('components/Sidebar.tsx', 'utf8');
        assert.match(sidebar, /inert=/, 'Sidebar.tsx should mark closed mobile drawer as inert');
        assert.match(sidebar, /aria-hidden=/, 'Sidebar.tsx should mark closed mobile drawer as aria-hidden');
    });

    it('adopts TabBar across SalesPage, InventoryPage, and CustomerDetailModal', () => {
        for (const file of [
            'components/SalesPage.tsx',
            'components/InventoryPage.tsx',
            'components/CustomerDetailModal.tsx',
        ]) {
            const content = fs.readFileSync(file, 'utf8');
            assert.match(content, /<TabBar\b/, `${file} should render shared TabBar`);
        }
    });

    it('keeps AppHeader and BottomNav outside <main> with a skip link in App.tsx', () => {
        const appSrc = fs.readFileSync('App.tsx', 'utf8');
        assert.match(appSrc, /href="#main-content"/, 'App.tsx should include a skip link to #main-content');
        const mainMatch = appSrc.match(/<main[\s\S]*?<\/main>/);
        assert.ok(mainMatch, 'App.tsx should render a <main> landmark');
        assert.doesNotMatch(mainMatch[0], /<AppHeader\b/, 'AppHeader must sit outside <main>');
        assert.doesNotMatch(mainMatch[0], /<BottomNav\b/, 'BottomNav must sit outside <main>');
    });

    it('exposes live regions and alert roles in Toast.tsx and LockScreen.tsx', () => {
        const toastSrc = fs.readFileSync('components/Toast.tsx', 'utf8');
        assert.match(toastSrc, /aria-live=/, 'Toast.tsx should declare aria-live');
        assert.match(toastSrc, /'alert'/, 'Toast.tsx should use role="alert" for error/warning toasts');
        assert.match(toastSrc, /'status'/, 'Toast.tsx should use role="status" for polite toasts');

        const lockSrc = fs.readFileSync('components/LockScreen.tsx', 'utf8');
        assert.match(lockSrc, /role="alert"/, 'LockScreen.tsx error banner should declare role="alert"');
    });

    it('does not strip focus outlines on .form-input or .form-group controls in index.css', () => {
        const css = fs.readFileSync('index.css', 'utf8');
        const formFocusBlocks = css.match(/(\.form-group[^{]*:focus|\.form-input:focus)\s*\{[^}]*\}/g) ?? [];
        assert.ok(formFocusBlocks.length >= 2, 'Expected form focus rules in index.css');
        for (const block of formFocusBlocks) {
            assert.doesNotMatch(block, /outline:\s*none/, `Focus rule strips outline: ${block}`);
        }
        assert.match(css, /\.form-input:focus-visible\s*\{[^}]*outline:\s*2px solid/, 'Expected .form-input:focus-visible outline');
    });
});
