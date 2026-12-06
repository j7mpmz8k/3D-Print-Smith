// Anchored so only standalone `img_<id>.png` references match: names like
// `myimg_3.png`, invalid ids like `img_0.png`, and suffixed names like
// `img_7.png_backup` must be left alone (and never rewritten).
const IMAGE_REFERENCE_PATTERN = /(?<![a-zA-Z0-9_-])img_([1-9]\d*)\.png(?![a-zA-Z0-9_.-])/g;

export class ScadParser {
  extractGeometryImageIds(scadCode: string): number[] {
    const imageIds: number[] = [];
    for (const match of scadCode.matchAll(IMAGE_REFERENCE_PATTERN)) {
      const imageId = Number(match[1]);
      if (!imageIds.includes(imageId)) {
        imageIds.push(imageId);
      }
    }
    return imageIds;
  }

  rewriteImageIds(scadCode: string, idMap: Map<number, number>): string {
    return scadCode.replace(IMAGE_REFERENCE_PATTERN, (match, digits: string) => {
      const imageId = Number(digits);
      const replacement = idMap.get(imageId);
      if (replacement === undefined) {
        return match;
      }
      return `img_${replacement}.png`;
    });
  }
}
