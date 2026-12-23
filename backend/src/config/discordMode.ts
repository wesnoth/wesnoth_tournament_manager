import { isProduction } from './securityConfig.js';

/**
 * Delivery mode of Discord messages, set with DISCORD_ENABLED:
 *   true      messages are sent to Discord
 *   simulate  messages are built and written to the log, never sent
 *   others    disabled, including a missing or misspelled value, so a
 *             configuration mistake can never publish anything
 *
 * Production does not accept `simulate`: `validateSecurityConfig` rejects it at
 * startup, and reading it as disabled here is a second line of defense.
 */
export type DiscordMode = 'live' | 'simulate' | 'disabled';

/**
 * Read on every call instead of at import time: this module can be imported
 * before the environment file is loaded.
 */
export function getDiscordMode(): DiscordMode {
  if (process.env.DISCORD_ENABLED === 'true') return 'live';
  return process.env.DISCORD_ENABLED === 'simulate' && !isProduction() ? 'simulate' : 'disabled';
}

const SIMULATED_THREAD_PREFIX = 'simulated-';

/**
 * Thread ID stored for a tournament created in simulate mode. Later messages
 * are only built for tournaments that have a thread, so without it nothing
 * after the creation could be simulated. Real Discord IDs are numeric, so the
 * prefix can never match one.
 */
export const simulatedThreadId = (tournamentId: string) => `${SIMULATED_THREAD_PREFIX}${tournamentId}`;

/** Whether a stored thread ID comes from simulate mode and does not exist in Discord. */
export const isSimulatedThreadId = (threadId: string) => threadId.startsWith(SIMULATED_THREAD_PREFIX);
