export function parseAge(input) {
  const n = parseInt(input, 10);
  return isNaN(n) ? 0 : n;
}

export function parsePrice(text) {
  return parseFloat(text);
}
