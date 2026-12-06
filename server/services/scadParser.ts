const IMAGE_REFERENCE_PATTERN = /img_(\d+)\.png/g;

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
