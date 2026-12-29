// Preserve the named travel tier when the catalogue category is generic.
export function publicCategory(pkg: { name: string; category: string }) {
  const tier = pkg.name.match(/\b(luxury|economy)\b/i)?.[0];
  return tier?.toLowerCase() ?? pkg.category;
}
