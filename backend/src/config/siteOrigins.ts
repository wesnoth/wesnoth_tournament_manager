/** Public site used when a request does not identify the site it came from. */
const PRODUCTION_ORIGIN = 'https://tournament.wesnoth.org';

/**
 * Exact origins that serve the frontend: production, TEST and the local Vite
 * dev server. This is both the CORS allowlist and the only set of sites that
 * application links may point to.
 */
export const allowedOrigins: ReadonlySet<string> = new Set([
  PRODUCTION_ORIGIN,
  'https://tournament-test.wesnoth.org',
  'http://localhost:5173',
]);

/**
 * Build the absolute URL of a tournament page for messages read outside the
 * application.
 *
 * The request's Origin header identifies the deployment without per-server
 * configuration, because browsers send it on every POST. It is client-supplied,
 * so it is only used when allowlisted: a forged value must never put a foreign
 * link in a public announcement. Non-browser clients send no Origin and get
 * the production site.
 *
 * @param tournamentId Application tournament ID.
 * @param requestOrigin Origin header of the request that created the tournament.
 */
export function buildTournamentUrl(tournamentId: string, requestOrigin?: string): string {
  const origin = requestOrigin && allowedOrigins.has(requestOrigin) ? requestOrigin : PRODUCTION_ORIGIN;
  return `${origin}/tournament/${encodeURIComponent(tournamentId)}`;
}
