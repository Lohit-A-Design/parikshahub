import { Redis } from 'ioredis';
import { config } from './config.js';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
/** Separate connection for blocking reads so they never hold up normal commands. */
export const newRedis = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });
