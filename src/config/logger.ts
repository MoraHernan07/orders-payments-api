type Level = 'info' | 'silent';

let currentLevel: Level = 'info';

export function setLogLevel(level: Level): void {
  currentLevel = level;
}

function write(stream: 'log' | 'error', level: string, event: string, data: Record<string, unknown>) {
  if (currentLevel === 'silent') return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...data });
  console[stream](line);
}

/** Structured (JSON) logs: one event name plus context, easy to search later. */
export const logger = {
  info: (event: string, data: Record<string, unknown> = {}) => write('log', 'info', event, data),
  warn: (event: string, data: Record<string, unknown> = {}) => write('log', 'warn', event, data),
  error: (event: string, data: Record<string, unknown> = {}) => write('error', 'error', event, data),
};
