// Preserve the named travel tier when the catalogue category is generic.
export function publicCategory(pkg: { name: string; category: string }) {
  const tier = pkg.name.match(/\b(luxury|economy)\b/i)?.[0];
  return tier?.toLowerCase() ?? pkg.category;
}

// Keep the hotel's own description when a single rating would contradict it.
export function hotelRatingConflict(pkg: { starRating: number; inclusions?: string[] }) {
  return (pkg.inclusions ?? []).some(item =>
    /\bhotels?\b/i.test(item) && Array.from(item.matchAll(/\b([1-5])\s*[-–]?\s*stars?\b/gi))
      .some(match => Number(match[1]) !== pkg.starRating));
}
