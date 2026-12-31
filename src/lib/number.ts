/** Accepts what people type for a ticket or order number: spaces, lower case, O for 0, I or L for 1. */
export function normaliseCode(typed: string): string {
  const clean = typed
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}
