import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const indexCss = fs.readFileSync(path.join(ROOT, 'index.css'), 'utf8');
const tailwindConfig = fs.readFileSync(path.join(ROOT, 'tailwind.config.js'), 'utf8');

type RGB = [number, number, number];

function parseColor(raw: string, vars: Record<string, string>): RGB {
  const trimmed = raw.trim();
  if (trimmed.startsWith('var(')) {
    const varName = trimmed.slice(4, -1).trim();
    const resolved = vars[varName];
    assert.ok(resolved, `Could not resolve CSS variable ${varName}`);
    return parseColor(resolved, vars);
  }
  const rgbVarMatch = trimmed.match(/^rgb\(\s*var\((--[^)]+)\)\s*\)$/);
  if (rgbVarMatch) {
    const resolved = vars[rgbVarMatch[1]];
    assert.ok(resolved, `Could not resolve RGB variable ${rgbVarMatch[1]}`);
    const parts = resolved.trim().split(/\s+/).map(Number);
    assert.equal(parts.length, 3, `Expected 3 RGB channels for ${rgbVarMatch[1]}`);
    return [parts[0], parts[1], parts[2]];
  }
  const hexMatch = trimmed.match(/^#([0-9a-fA-F]{6})$/);
  if (hexMatch) {
    const h = hexMatch[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgbMatch = trimmed.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\)$/);
  if (rgbMatch) {
    return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
  }
  throw new Error(`Unsupported color format: ${raw}`);
}

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relativeLuminance([r, g, b]: RGB): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(a: RGB, b: RGB): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractBlockVars(css: string, selectorRegex: RegExp): Record<string, string> {
  const match = css.match(selectorRegex);
  assert.ok(match, `Could not find CSS block matching ${selectorRegex}`);
  const block = match[1];
  const vars: Record<string, string> = {};
  for (const m of block.matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) {
    vars[m[1]] = m[2].trim();
  }
  return vars;
}

const lightVars = extractBlockVars(indexHtml, /:root\s*\{([\s\S]*?)\n\s*\}/);
const darkVars = {
  ...lightVars,
  ...extractBlockVars(indexHtml, /body\.dark\s*\{([\s\S]*?)\n\s*\}/),
};
const highContrastVars = {
  ...darkVars,
  ...extractBlockVars(indexHtml, /body\.dark\.high-contrast,\s*body\.high-contrast\s*\{([\s\S]*?)\n\s*\}/),
};

function assertThemeContrast(
  name: string,
  vars: Record<string, string>,
  minText: number,
  minBorder: number,
) {
  const surfaces = ['--bg-primary', '--bg-secondary', '--bg-tertiary'] as const;
  const textTokens = [
    '--text-primary',
    '--text-secondary',
    '--text-muted',
    '--brand-red',
    '--link-color',
    '--status-green-text',
    '--status-red-text',
    '--status-yellow-text',
    '--status-blue-text',
    '--status-purple-text',
  ] as const;

  for (const bgToken of surfaces) {
    const bg = parseColor(vars[bgToken], vars);
    for (const fgToken of textTokens) {
      const fg = parseColor(vars[fgToken], vars);
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= minText,
        `${name}: ${fgToken} on ${bgToken} contrast ${ratio.toFixed(2)} < ${minText}`,
      );
    }

    const border = parseColor(vars['--border-color'], vars);
    const borderRatio = contrastRatio(border, bg);
    assert.ok(
      borderRatio >= minBorder,
      `${name}: --border-color on ${bgToken} contrast ${borderRatio.toFixed(2)} < ${minBorder}`,
    );
  }

  const buttonPairs: [string, string][] = [
    ['--brand-red-on-solid', '--brand-red-solid'],
    ['--brand-red-on-solid', '--btn-success-bg'],
    ['--brand-red-on-solid', '--btn-danger-bg'],
    ['--brand-red-on-solid', '--btn-warning-bg'],
    ['--brand-red-on-solid', '--btn-info-bg'],
    ['--brand-red-on-solid', '--btn-indigo-bg'],
    ['--brand-red-on-solid', '--btn-purple-bg'],
    ['--status-green-text', '--status-green-bg'],
    ['--status-red-text', '--status-red-bg'],
    ['--status-yellow-text', '--status-yellow-bg'],
    ['--status-blue-text', '--status-blue-bg'],
    ['--status-purple-text', '--status-purple-bg'],
  ];

  for (const [fgToken, bgToken] of buttonPairs) {
    const fg = parseColor(vars[fgToken], vars);
    const bg = parseColor(vars[bgToken], vars);
    const ratio = contrastRatio(fg, bg);
    assert.ok(
      ratio >= minText,
      `${name}: ${fgToken} on ${bgToken} contrast ${ratio.toFixed(2)} < ${minText}`,
    );
  }
}

describe('WCAG 2.1 theme contrast & accessibility guardrails', () => {
  it('allows pinch-to-zoom in index.html viewport meta tag', () => {
    const viewportMatch = indexHtml.match(/<meta\s+name="viewport"\s+content="([^"]+)"/i);
    assert.ok(viewportMatch, 'Viewport meta tag missing');
    const content = viewportMatch[1];
    assert.doesNotMatch(content, /user-scalable\s*=\s*no/i);
    assert.doesNotMatch(content, /maximum-scale\s*=\s*1(\.0)?/i);
  });

  it('passes all WCAG 2.1 AA pairs in Light theme', () => {
    assertThemeContrast('Light (AA)', lightVars, 4.5, 3.0);
  });

  it('passes all WCAG 2.1 AA pairs in Dark theme', () => {
    assertThemeContrast('Dark (AA)', darkVars, 4.5, 3.0);
  });

  it('passes all WCAG 2.1 AAA pairs in High-Contrast theme', () => {
    assertThemeContrast('High-Contrast (AAA)', highContrastVars, 7.0, 4.5);
    const focusOutline = parseColor(highContrastVars['--focus-outline-color'], highContrastVars);
    const bgPrimary = parseColor(highContrastVars['--bg-primary'], highContrastVars);
    assert.ok(contrastRatio(focusOutline, bgPrimary) >= 7.0, 'High-contrast focus ring must be >= 7.0:1');
  });

  it('configures Tailwind with class darkMode and theme-aware brand-red', () => {
    assert.match(tailwindConfig, /darkMode:\s*['"]class['"]/);
    assert.match(tailwindConfig, /'brand-red':\s*'rgb\(var\(--brand-red-rgb\)\s*\/\s*<alpha-value>\)'/);
  });

  it('includes reduced-motion rules and 44x44px touch target sizing in index.css', () => {
    assert.match(indexCss, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
    assert.match(indexCss, /@media\s*\(\s*pointer:\s*coarse\s*\)/);
    assert.match(indexCss, /body\.density-comfort\s+\.btn-icon/);
    assert.match(indexCss, /body\.density-comfort\s+\.tab-btn/);
    assert.match(indexCss, /body\.density-comfort\s+\.filter-pill/);
    assert.match(indexCss, /body\.density-comfort\s+\.firm-switcher-btn/);
    assert.match(indexCss, /body\.density-comfort\s+\.btn-sm/);
    assert.doesNotMatch(indexCss, /::placeholder[\s\S]*?opacity:\s*0\.7/);
  });
});
