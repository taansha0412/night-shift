export function buildUrl(path, options = {}) {
  return `${options.base ?? "https://example.com"}/${path}`;
}

export function connect(host, settings = { retries: 3, timeout: 5000 }) {
  return { host, ...settings };
}
