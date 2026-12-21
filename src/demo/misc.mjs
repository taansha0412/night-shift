export function toPort(value) {
  return parseInt(value, 10);
}

export function toRatio(value) {
  return parseFloat(value) / 100;
}

export function log(message, config = {}) {
  return config.prefix ? `${config.prefix} ${message}` : message;
}
