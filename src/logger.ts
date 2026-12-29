import { pino } from 'pino';
import { config } from './config.ts';

// JSON logs, one line each. Always add an `event` name, e.g. { event: 'bid.accepted' }.
export const logger = pino({ level: config.LOG_LEVEL });
