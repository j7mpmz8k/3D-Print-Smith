import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ScadParser } from '../services/scadParser';

const scadParser = new ScadParser();

describe('ScadParser', () => {
  it('extracts unique geometry image ids in order of first appearance', () => {
    const scadCode = `// lithophane for image 7
width = 100;
scale([1, 1, 1]) surface(file = "img_7.png", invert = true);
translate([0, 0, -1]) cube([width, width, 1]);
surface(file = "img_3.png");
surface(file = "img_7.png");
`;

    assert.deepEqual(scadParser.extractGeometryImageIds(scadCode), [7, 3]);
  });

  it('extracts no ids from code without image references', () => {
    const codesWithoutImages = [
      '',
      'cube(10);',
      '// Describe your part in the prompt box.\ncube(10);',
      'surface(file = "photo.png");',
      'include <img_helper.scad>;',
    ];

    for (const scadCode of codesWithoutImages) {
      assert.deepEqual(scadParser.extractGeometryImageIds(scadCode), []);
    }
  });

  it('ignores names that are not img_<digits>.png', () => {
    const scadCode = [
      'surface(file = "img_.png");',
      'surface(file = "img_12.jpg");',
      'surface(file = "img.png");',
      'surface(file = "IMG_4.PNG");',
      'surface(file = "img_5.svg");',
    ].join('\n');

    assert.deepEqual(scadParser.extractGeometryImageIds(scadCode), []);
  });

  it('ignores img_<id>.png references embedded in longer or invalid file names', () => {
    // The pattern is anchored to non-name characters on both sides, requires an
    // id starting at 1, and refuses a suffix glued onto the .png extension.
    const idMap = new Map<number, number>([
      [3, 99],
      [0, 88],
      [7, 77],
    ]);
    const scadCode = [
      'surface(file = "myimg_3.png");',
      'surface(file = "img_0.png");',
      'surface(file = "img_7.png_backup");',
    ].join('\n');

    assert.deepEqual(scadParser.extractGeometryImageIds(scadCode), []);
    assert.equal(scadParser.rewriteImageIds(scadCode, idMap), scadCode);
  });

  it('rewrites mapped ids and leaves unmapped ids unchanged', () => {
    const idMap = new Map<number, number>([
      [3, 11],
      [4, 22],
    ]);
    const scadCode = [
      'surface(file = "img_3.png");',
      'surface(file = "img_4.png");',
      'surface(file = "img_99.png");',
      'surface(file = "img_3.png");',
    ].join('\n');

    const rewritten = scadParser.rewriteImageIds(scadCode, idMap);
    assert.deepEqual(rewritten.split('\n'), [
      'surface(file = "img_11.png");',
      'surface(file = "img_22.png");',
      'surface(file = "img_99.png");',
      'surface(file = "img_11.png");',
    ]);
  });

  it('rewrites ids on the same line and inside comments', () => {
    const idMap = new Map<number, number>([[42, 7]]);
    const scadCode = '// PrintSmith lithophane (image 42)\nsurface(file = "img_42.png", invert = true);';

    assert.equal(
      scadParser.rewriteImageIds(scadCode, idMap),
      '// PrintSmith lithophane (image 42)\nsurface(file = "img_7.png", invert = true);',
    );
  });

  it('returns the code unchanged for an empty map or unmapped references', () => {
    const scadCode = 'surface(file = "img_5.png");';

    assert.equal(scadParser.rewriteImageIds(scadCode, new Map<number, number>()), scadCode);
    assert.equal(
      scadParser.rewriteImageIds(scadCode, new Map<number, number>([[6, 7]])),
      scadCode,
    );
    assert.equal(scadParser.rewriteImageIds('cube(10);', new Map<number, number>([[5, 6]])), 'cube(10);');
  });

  it('round-trips a remix rewrite through the extractor', () => {
    const originalCode = 'surface(file = "img_8.png");\nsurface(file = "img_9.png");';
    const idMap = new Map<number, number>([
      [8, 21],
      [9, 22],
    ]);

    const rewritten = scadParser.rewriteImageIds(originalCode, idMap);
    assert.deepEqual(scadParser.extractGeometryImageIds(rewritten), [21, 22]);
  });
});