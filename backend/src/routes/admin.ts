import { Router, type Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { pool, query } from '../config/database.js';
import { queryPhpbb } from '../config/phpbbDatabase.js';
import { adminMiddleware, authMiddleware, moderatorOrAdminMiddleware, AuthRequest } from '../middleware/auth.js';
import { unlockAccount, lockoutRemainingSeconds } from '../services/accountLockout.js';
import { logAuditEvent, getUserIP, getUserAgent } from '../middleware/audit.js';
import { performQueuedGlobalStatsRecalculation } from '../services/globalRecalculationService.js';
import {
  enqueueGlobalStatsRecalculation,
  getActiveGlobalStatsRecalculationJobId,
  getGlobalStatsRecalculationJob,
  GlobalStatsRecalculationInProgressError,
} from '../services/globalStatsRecalculationJobService.js';
import { isTournamentOrganizer } from '../services/tournamentAuthorizationService.js';
import {
  BalanceSnapshotRecalculationInProgressError,
  enqueueBalanceHistoryRebuild,
  getActiveBalanceHistoryRebuildJobId,
  getBalanceHistoryRebuildJob,
} from '../services/balanceHistoryRebuildJobService.js';
import { DEFAULT_THEME_SETTING_KEY, isSupportedTheme } from '../services/themeSettingsService.js';
import { getSystemPauseStatus, globalRecalculationMiddleware, invalidateNonAdminTokens } from '../services/systemPauseService.js';

const router = Router();

// List users for the shared Manage Users page. Moderators need read access so
// they can act on eligible accounts, while mutation endpoints enforce their
// narrower permissions independently.
router.get('/users/all', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const result = await query(
      `SELECT id, nickname, language, discord_id, is_admin, is_streamer, is_active, is_blocked, is_rated, elo_rating, level, enable_ranked, matches_played, total_wins, total_losses, created_at, updated_at, locked_until
       FROM users_extension 
       WHERE id != '00000000-0000-0000-0000-000000000000'
       ORDER BY created_at DESC`
    );

    // Fetch moderator group members from forum DB and mark them
    const groupId = process.env.FORUM_MODERATOR_GROUP_ID;
    let moderatorNicknames = new Set<string>();
    if (groupId) {
      try {
        const modResult = await queryPhpbb(
          `SELECT u.username_clean
           FROM phpbb3_users u
           JOIN phpbb3_user_group ug ON u.user_id = ug.user_id
           WHERE ug.group_id = ?`,
          [Number(groupId)]
        );
        moderatorNicknames = new Set((modResult as any[]).map((r: any) => r.username_clean.toLowerCase()));
      } catch (modErr) {
        console.error('Failed to fetch forum moderators for user list:', modErr);
      }
    }

    // Expose the temporary failed-login lockout as remaining seconds instead of
    // the raw timestamp, so the client never compares server and browser clocks
    // or mistakes an expired (lazily cleared) `locked_until` for an active lock.
    const users = result.rows.map(({ locked_until, ...u }: any) => ({
      ...u,
      is_moderator: !u.is_admin && moderatorNicknames.has((u.nickname || '').toLowerCase()),
      lockout_remaining_seconds: lockoutRemainingSeconds(locked_until),
    }));

    res.json(users);
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// Unlock a user account and clear both lockout state and the blocked flag.
router.post('/users/:id/unlock', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const ip = getUserIP(req);

    if (process.env.BACKEND_DEBUG_LOGS === 'true') {
      console.log('🔓 [UNLOCK ENDPOINT] Called for user ID:', id);
    }

    // Get user info for logging and Discord notifications
    const userInfo = await query('SELECT nickname, discord_id, is_admin FROM users_extension WHERE id = ?', [id]);
    if (userInfo.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = userInfo.rows[0];

    if (user.is_admin) {
      return res.status(403).json({ error: 'Cannot unblock an admin user' });
    }

    // Unlock account - reset failed attempts and unblock
    await unlockAccount(id);
    await query('UPDATE users_extension SET is_blocked = 0 WHERE id = ?', [id]);

    if (process.env.BACKEND_DEBUG_LOGS === 'true') {
      console.log('✅ User unlocked and unblocked:', user.nickname);
    }

    await logAuditEvent({
      event_type: 'USER_UNBLOCKED',
      user_id: req.userId,
      ip_address: ip,
      user_agent: getUserAgent(req),
      details: { target_user_id: id, target_nickname: user.nickname }
    });

    res.json({ message: 'Account unlocked successfully' });
  } catch (error) {
    console.error('Unlock account error:', error);
    res.status(500).json({ error: 'Failed to unlock account' });
  }
});

/**
 * Clear only the temporary failed-login lockout (`failed_login_attempts` and
 * `locked_until`) so a player locked out by someone guessing their password can
 * log in again before the lockout expires.
 *
 * Unlike `/users/:id/unlock`, this never touches `is_blocked`: a moderator
 * releasing a lockout must not silently lift a block set by an administrator.
 * Moderators may clear lockouts on regular accounts; clearing an administrator
 * account's lockout requires an administrator.
 */
router.post('/users/:id/clear-lockout', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;

    const target = await query('SELECT nickname, is_admin, locked_until FROM users_extension WHERE id = ?', [id]);
    if (target.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const user = target.rows[0];

    if (user.is_admin) {
      // moderatorOrAdminMiddleware also lets forum moderators through, so the
      // administrator requirement for admin targets is checked here.
      const requester = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
      if (!requester.rows[0]?.is_admin) {
        return res.status(403).json({ error: 'Only administrators can clear the lockout of an admin account' });
      }
    }

    const remainingSeconds = lockoutRemainingSeconds(user.locked_until);
    await unlockAccount(id);

    await logAuditEvent({
      event_type: 'ACCOUNT_UNLOCKED',
      user_id: req.userId,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: { target_user_id: id, target_nickname: user.nickname, remaining_seconds: remainingSeconds }
    });

    res.json({ message: 'Account lockout cleared' });
  } catch (error) {
    console.error('Clear lockout error:', error);
    res.status(500).json({ error: 'Failed to clear account lockout' });
  }
});

// =============================
// User management endpoints
// =============================

/**
 * Record a staff mutation as an `ADMIN_ACTION` audit event.
 *
 * `action` is an UPPER_SNAKE_CASE verb in the past tense and names what
 * changed; `details` carries the identifiers needed to reconstruct the change
 * later (target ids plus names, because the target row may be deleted).
 * Call it only after the mutation succeeded, so every event describes a change
 * that actually happened. `logAuditEvent` never throws: a failed audit write
 * is reported on the console and does not undo or block the staff action.
 */
async function auditStaffAction(req: AuthRequest, action: string, details: Record<string, unknown> = {}) {
  await logAuditEvent({
    event_type: 'ADMIN_ACTION',
    user_id: req.userId,
    username: req.username,
    ip_address: getUserIP(req),
    user_agent: getUserAgent(req),
    details: { action, ...details },
  });
}

// Create a multilingual news publication.
// Body: { en: {title, content}, es: {title, content}, zh: {title, content}, de: {title, content}, ru: {title, content} }
router.post('/news', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const languages = ['en', 'es', 'zh', 'de', 'ru'];
    
    // English is required
    const enData = req.body.en;
    if (!enData || !enData.title || !enData.content) {
      return res.status(400).json({ error: 'English title and content are required' });
    }

    const createdNewsId = uuidv4();
    const createdLanguages: string[] = [];
    for (const lang of languages) {
      const langData = req.body[lang];
      // Skip languages that are not provided (except English which is required)
      if (!langData || !langData.title || !langData.content) {
        continue;
      }

      await query(
        `INSERT INTO news (id, title, content, language_code, author_id, published_at)
         VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [createdNewsId, langData.title, langData.content, lang, req.userId]
      );
      createdLanguages.push(lang);
    }

    await auditStaffAction(req, 'NEWS_CREATED', { news_id: createdNewsId, title: enData.title, languages: createdLanguages });

    res.status(201).json({ id: createdNewsId });
  } catch (error: any) {
    console.error('News creation error:', error);
    res.status(500).json({ error: 'Failed to create news' });
  }
});

// Update news (multi-language)
// Body: { en: {title, content}, es: {title, content}, ... }
router.put('/news/:id', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const languages = ['en', 'es', 'zh', 'de', 'ru'];

    // English is required
    const enData = req.body.en;
    if (!enData || !enData.title || !enData.content) {
      return res.status(400).json({ error: 'English title and content are required' });
    }

    // Update existing news for each language (preserving created_at, published_at, and updating only updated_at)
    const updatedLanguages: string[] = [];
    for (const lang of languages) {
      const langData = req.body[lang];
      // Skip languages that are not provided (except English which is required)
      if (!langData || !langData.title || !langData.content) {
        continue;
      }

      // Check if record exists for this language
      const existsResult = await query(
        `SELECT id FROM news WHERE id = ? AND language_code = ?`,
        [id, lang]
      );

      if (existsResult.rows.length > 0) {
        // Update existing record, only updating title, content, and updated_at
        await query(
          `UPDATE news 
           SET title = ?, content = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND language_code = ?`,
          [langData.title, langData.content, id, lang]
        );
      } else {
        // Insert new language version (if it doesn't exist)
        await query(
          `INSERT INTO news (id, title, content, language_code, author_id, published_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          [id, langData.title, langData.content, lang, req.userId]
        );
      }
      updatedLanguages.push(lang);
    }

    await auditStaffAction(req, 'NEWS_UPDATED', { news_id: id, title: enData.title, languages: updatedLanguages });

    res.json({ message: 'News updated' });
  } catch (error: any) {
    console.error('News update error:', error);
    res.status(500).json({ error: 'Failed to update news' });
  }
});

// Delete news (deletes all language versions)
router.delete('/news/:id', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    // Read the English title first: once deleted, the id alone cannot tell
    // a reviewer which publication was removed.
    const existing = await query(`SELECT title FROM news WHERE id = ? AND language_code = 'en'`, [id]);
    const result = await query('DELETE FROM news WHERE id = ?', [id]);
    if ((result.rowCount ?? 0) > 0) {
      await auditStaffAction(req, 'NEWS_DELETED', {
        news_id: id,
        title: existing.rows[0]?.title ?? null,
        deleted_rows: result.rowCount,
      });
    }
    res.json({ message: 'News deleted' });
  } catch (error) {
    console.error('News delete error:', error);
    res.status(500).json({ error: 'Failed to delete news' });
  }
});

// Get all news publications for administration.
router.get('/news', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const result = await query(
      `SELECT n.id, n.title, n.content, n.published_at, n.language_code, u.nickname as author 
       FROM news n
       LEFT JOIN users_extension u ON n.author_id = u.id
       ORDER BY n.published_at DESC, n.language_code ASC`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch news' });
  }
});

// Block user — accessible to admins and tournament moderators (cannot block admins)
router.post('/users/:id/block', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;

    const target = await query(`SELECT id, nickname, is_admin FROM users_extension WHERE id = ?`, [id]);
    if (target.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    if (target.rows[0].is_admin) return res.status(403).json({ error: 'Cannot block an admin user' });

    // Revoke existing sessions as well: tokens issued before this moment fail the
    // `token_invalidated_at` check even if the blocked-account check were bypassed.
    // Unblocking needs no counterpart, because a new login issues a newer token.
    await query(
      `UPDATE users_extension SET is_blocked = 1, token_invalidated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [id]
    );

    await logAuditEvent({
      event_type: 'USER_BLOCKED',
      user_id: req.userId,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: { target_user_id: id, target_nickname: target.rows[0].nickname }
    });

    const result = await query(`SELECT id, nickname, is_blocked, is_admin FROM users_extension WHERE id = ?`, [id]);
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Failed to block user' });
  }
});

/**
 * Grant or revoke the site-admin role and record who did it.
 *
 * The target is looked up first so a missing user is a 404 without a write,
 * and the audit entry carries the previous value: a request that does not
 * change the role is still recorded, because the attempt itself matters when
 * reviewing privilege changes. `adminMiddleware` re-reads `is_admin` on every
 * request, so a revocation takes effect immediately without ending sessions.
 */
async function setSiteAdminRole(req: AuthRequest, res: Response, grant: boolean) {
  try {
    const target = await query('SELECT id, nickname, is_admin FROM users_extension WHERE id = ?', [req.params.id]);
    if (target.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const user = target.rows[0];

    await query('UPDATE users_extension SET is_admin = ? WHERE id = ?', [grant ? 1 : 0, user.id]);

    await logAuditEvent({
      event_type: grant ? 'ADMIN_GRANTED' : 'ADMIN_REVOKED',
      user_id: req.userId,
      username: req.username,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: { target_user_id: user.id, target_nickname: user.nickname, previous_is_admin: !!user.is_admin },
    });

    const result = await query('SELECT id, nickname, is_blocked, is_admin FROM users_extension WHERE id = ?', [user.id]);
    return res.json(result.rows[0]);
  } catch (error) {
    console.error(grant ? 'Make admin error:' : 'Remove admin error:', error);
    return res.status(500).json({ error: grant ? 'Failed to make user admin' : 'Failed to remove admin' });
  }
}

// Make user admin
router.post('/users/:id/make-admin', authMiddleware, adminMiddleware, (req: AuthRequest, res) => setSiteAdminRole(req, res, true));

// Remove admin
router.post('/users/:id/remove-admin', authMiddleware, adminMiddleware, (req: AuthRequest, res) => setSiteAdminRole(req, res, false));

// Grant streamer capability. This is global and does not alter admin or moderator status.
router.post('/users/:id/make-streamer', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const target = await query('SELECT id, nickname FROM users_extension WHERE id = ?', [req.params.id]);
    if (!target.rows.length) return res.status(404).json({ error: 'User not found' });
    await query(
      'UPDATE users_extension SET is_streamer = 1 WHERE id = ?',
      [req.params.id]
    );
    await logAuditEvent({
      event_type: 'STREAMER_GRANTED',
      user_id: req.userId,
      username: req.username,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: { target_user_id: target.rows[0].id, target_nickname: target.rows[0].nickname },
    });
    const user = await query('SELECT id, nickname, is_admin, is_streamer FROM users_extension WHERE id = ?', [req.params.id]);
    return res.json(user.rows[0]);
  } catch (error) {
    console.error('Make streamer error:', error);
    return res.status(500).json({ error: 'Failed to grant streamer capability' });
  }
});

// Revoke streamer capability without changing any other user role.
router.post('/users/:id/remove-streamer', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const target = await query('SELECT id, nickname FROM users_extension WHERE id = ?', [req.params.id]);
    if (!target.rows.length) return res.status(404).json({ error: 'User not found' });
    await query(
      'UPDATE users_extension SET is_streamer = 0 WHERE id = ?',
      [req.params.id]
    );
    await logAuditEvent({
      event_type: 'STREAMER_REVOKED',
      user_id: req.userId,
      username: req.username,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: { target_user_id: target.rows[0].id, target_nickname: target.rows[0].nickname },
    });
    const user = await query('SELECT id, nickname, is_admin, is_streamer FROM users_extension WHERE id = ?', [req.params.id]);
    return res.json(user.rows[0]);
  } catch (error) {
    console.error('Remove streamer error:', error);
    return res.status(500).json({ error: 'Failed to revoke streamer capability' });
  }
});

// Queue a global replay of all non-cancelled matches. The replay runs in the
// background because its duration grows with the complete match history.
router.post('/recalculate-all-stats', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Verify admin status
    const adminResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (adminResult.rows.length === 0 || !adminResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Admin access required' });
    }

    if (process.env.BACKEND_DEBUG_LOGS === 'true') {
      console.log(`🔄 Starting global stats recalculation by admin ${req.userId}`);
    }

    const jobId = await enqueueGlobalStatsRecalculation({
      requestedBy: req.userId ?? null,
      reason: 'ADMIN_MANUAL_RECALCULATION',
      execute: performQueuedGlobalStatsRecalculation,
    });

    await auditStaffAction(req, 'GLOBAL_STATS_RECALCULATION_QUEUED', { job_id: jobId });

    res.status(202).json({
      message: 'Global stats recalculation queued',
      jobId,
      status: 'queued',
    });
  } catch (error: any) {
    if (error instanceof GlobalStatsRecalculationInProgressError) {
      return res.status(409).json({ error: error.message, jobId: error.jobId });
    }
    console.error('Global stats recalculation error:', error);
    res.status(500).json({ error: 'Failed to queue stats recalculation' });
  }
});

// Read progress for a queued or completed global statistics recalculation.
router.get('/recalculate-all-stats/:jobId', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const job = await getGlobalStatsRecalculationJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Recalculation job not found' });
    res.json(job);
  } catch (error) {
    console.error('Global stats recalculation status error:', error);
    res.status(500).json({ error: 'Failed to fetch recalculation status' });
  }
});

/** Parse and bound audit-log retention windows before they reach SQL. */
function parseAuditDays(value: unknown, fallback: number): number | null {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 3650 ? parsed : null;
}

/** Convert MariaDB JSON text into the object shape expected by the admin UI. */
function parseAuditDetails(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
    } catch {
      return { raw: value };
    }
  }
  return { value };
}

// Get audit logs — accessible to admins and tournament moderators.
router.get('/audit-logs', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { eventType, username, ipAddress } = req.query;
    const daysBack = parseAuditDays(req.query.daysBack, 7);
    if (daysBack === null) {
      return res.status(400).json({ error: 'daysBack must be an integer between 1 and 3650' });
    }

    // Build WHERE clause
    let whereConditions: string[] = [];
    let params: any[] = [];

    // Filter by date range. The value is validated and bounded above.
    whereConditions.push(`created_at >= DATE_SUB(NOW(), INTERVAL ${daysBack} DAY)`);

    if (eventType) {
      if (typeof eventType !== 'string' || eventType.trim().length > 50) {
        return res.status(400).json({ error: 'eventType must be at most 50 characters' });
      }
      whereConditions.push(`event_type = ?`);
      params.push(eventType.trim());
    }

    if (username) {
      if (typeof username !== 'string' || username.length > 255) {
        return res.status(400).json({ error: 'username must be at most 255 characters' });
      }
      whereConditions.push(`username LIKE ?`);
      params.push(`%${username}%`);
    }

    if (ipAddress) {
      if (typeof ipAddress !== 'string' || ipAddress.length > 45) {
        return res.status(400).json({ error: 'ipAddress must be at most 45 characters' });
      }
      whereConditions.push(`ip_address = ?`);
      params.push(ipAddress.trim());
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    const result = await query(
      `SELECT id, event_type, user_id, username, ip_address, user_agent, details, created_at
       FROM audit_logs
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT 1000`,
      params
    );

    res.json(result.rows.map((row: any) => ({
      ...row,
      details: parseAuditDetails(row.details),
    })));
  } catch (error) {
    console.error('Audit logs fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch audit logs' });
  }
});

// Delete selected audit logs. Only administrators may destroy audit history.
router.delete('/audit-logs', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { logIds } = req.body;

    if (!Array.isArray(logIds) || logIds.length === 0 || logIds.length > 500) {
      return res.status(400).json({ error: 'Provide between 1 and 500 log IDs' });
    }

    if (!logIds.every((id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
      return res.status(400).json({ error: 'All log IDs must be valid UUIDs' });
    }

    // Delete logs with proper parameterized query
    const placeholders = logIds.map(() => '?').join(',');
    await query(
      `DELETE FROM audit_logs WHERE id IN (${placeholders})`,
      logIds
    );

    // Log this admin action
    await logAuditEvent({
      event_type: 'ADMIN_ACTION',
      user_id: req.userId,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: { action: 'delete_audit_logs', count: logIds.length }
    });

    res.json({ message: `Deleted ${logIds.length} audit log(s)` });
  } catch (error) {
    console.error('Audit logs delete error:', error);
    res.status(500).json({ error: 'Failed to delete audit logs' });
  }
});

// Delete old audit logs (older than X days). Only administrators may purge history.
router.delete('/audit-logs/old', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const daysBack = parseAuditDays(req.body?.daysBack, 30);
    if (daysBack === null) {
      return res.status(400).json({ error: 'daysBack must be an integer between 1 and 3650' });
    }

    // Get count before deletion
    const countBefore = await query(
      `SELECT COUNT(*) as count FROM audit_logs 
       WHERE created_at < DATE_SUB(NOW(), INTERVAL ${daysBack} DAY)`
    );

    // Delete old logs
    await query(
      `DELETE FROM audit_logs 
       WHERE created_at < DATE_SUB(NOW(), INTERVAL ${daysBack} DAY)`
    );

    const deletedCount = parseInt(countBefore.rows[0].count);

    // Log this admin action
    await logAuditEvent({
      event_type: 'ADMIN_ACTION',
      user_id: req.userId,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: { action: 'delete_old_audit_logs', daysBack, count: deletedCount }
    });

    res.json({ message: `Deleted ${deletedCount} old audit log(s)` });
  } catch (error) {
    console.error('Audit logs cleanup error:', error);
    res.status(500).json({ error: 'Failed to delete old audit logs' });
  }
});

const REPLAY_PAGE_SIZE = 20;
const REPLAY_STATUSES = new Set([
  'new', 'processing', 'parsed', 'completed', 'error', 'failed',
  'rejected', 'due', 'skipped', 'discarded', 'reported',
]);

/** Parse and validate the administrative replay list page number. */
function parseReplayPage(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return 1;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const page = Number(value);
  return Number.isSafeInteger(page) && page >= 1 && page <= 100_000 ? page : null;
}

/** Return the map expression used by the UI, preferring parsed replay metadata. */
const effectiveReplayMapSql = `COALESCE(
  CASE WHEN JSON_VALID(parse_summary) THEN COALESCE(
    NULLIF(JSON_UNQUOTE(JSON_EXTRACT(parse_summary, '$.finalMap')), ''),
    NULLIF(JSON_UNQUOTE(JSON_EXTRACT(parse_summary, '$.forumMap')), ''),
    NULLIF(JSON_UNQUOTE(JSON_EXTRACT(parse_summary, '$.resolvedMap')), '')
  ) END,
  map_name
)`;

// List replays with filtering — accessible to admins and tournament moderators.
router.get('/replays', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { status, page = '1', game_id, map, player } = req.query;
    const pageNum = parseReplayPage(page);
    if (pageNum === null) {
      return res.status(400).json({ error: 'page must be an integer between 1 and 100000' });
    }

    const params: any[] = [];
    let where = 'WHERE deleted_at IS NULL';

    if (status && status !== 'all') {
      if (typeof status !== 'string' || !REPLAY_STATUSES.has(status)) {
        return res.status(400).json({ error: 'Unsupported replay status filter' });
      }
      if (status === 'reported') {
        where += ' AND match_id IS NOT NULL';
      } else {
        where += ' AND parse_status = ?';
        params.push(status);
      }
    }

    // Filter by game ID only after strict validation; invalid numeric input must not become NaN.
    if (game_id) {
      if (typeof game_id !== 'string' || !/^\d+$/.test(game_id)) {
        return res.status(400).json({ error: 'game_id must be a positive integer' });
      }
      const gameId = Number(game_id);
      if (!Number.isSafeInteger(gameId) || gameId < 1 || gameId > 4_294_967_295) {
        return res.status(400).json({ error: 'game_id must be a valid unsigned integer' });
      }
      where += ' AND game_id = ?';
      params.push(gameId);
    }

    if (map) {
      if (typeof map !== 'string' || map.trim().length > 255) {
        return res.status(400).json({ error: 'map must be at most 255 characters' });
      }
      where += ` AND LOWER(${effectiveReplayMapSql}) LIKE ?`;
      params.push(`%${map.trim().toLowerCase()}%`);
    }

    if (player) {
      if (typeof player !== 'string' || player.trim().length > 255) {
        return res.status(400).json({ error: 'player must be at most 255 characters' });
      }
      where += ` AND CASE WHEN JSON_VALID(parse_summary) THEN
        JSON_SEARCH(LOWER(parse_summary), 'one', ?, NULL, '$.forumPlayers[*].user_name')
        ELSE NULL END IS NOT NULL`;
      params.push(`%${player.trim().toLowerCase()}%`);
    }

    const countResult = await query(`SELECT COUNT(*) AS total FROM replays ${where}`, params);
    const total = Number(countResult.rows[0]?.total || 0);
    const totalPages = Math.ceil(total / REPLAY_PAGE_SIZE);
    const offset = (pageNum - 1) * REPLAY_PAGE_SIZE;
    const result = await query(
      `SELECT id, game_id, instance_uuid, replay_filename, parse_status, match_id,
              integration_confidence, parse_error_message, parse_summary,
              detected_at, start_time, map_name
       FROM replays ${where}
       ORDER BY detected_at DESC, id DESC
       LIMIT ? OFFSET ?`,
      [...params, REPLAY_PAGE_SIZE, offset]
    );

    res.json({
      replays: result.rows,
      pagination: {
        page: pageNum,
        limit: REPLAY_PAGE_SIZE,
        total,
        totalPages,
        showing: result.rows.length
      }
    });
  } catch (error) {
    console.error('List replays error:', error);
    res.status(500).json({ error: 'Failed to fetch replays' });
  }
});

// Force-discard an unprocessed replay — accessible to admins and tournament moderators
router.post('/replays/:replayId/force-discard', moderatorOrAdminMiddleware, globalRecalculationMiddleware, async (req: AuthRequest, res) => {
  try {
    const { replayId } = req.params;

    const replayResult = await query(
      `SELECT id, parse_status, replay_filename FROM replays WHERE id = ? AND deleted_at IS NULL`,
      [replayId]
    );
    if (replayResult.rows.length === 0) {
      return res.status(404).json({ error: 'Replay not found' });
    }

    const replay = replayResult.rows[0];
    const allowedStatuses = ['new', 'parsed', 'error'];
    if (!allowedStatuses.includes(replay.parse_status)) {
      return res.status(400).json({
        error: `Cannot discard replay with status '${replay.parse_status}'. Allowed: ${allowedStatuses.join(', ')}`
      });
    }

    await query(`UPDATE replays SET parse_status = 'rejected', updated_at = NOW() WHERE id = ?`, [replayId]);

    await logAuditEvent({
      event_type: 'REPLAY_FORCE_DISCARDED',
      user_id: req.userId,
      username: req.username,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: { replay_id: replayId, filename: replay.replay_filename, previous_status: replay.parse_status, source: 'admin_replays' }
    });

    res.json({ status: 'success', message: 'Replay force-discarded', replay_id: replayId });
  } catch (error) {
    console.error('Force discard replay error:', error);
    res.status(500).json({ error: 'Failed to discard replay' });
  }
});

// Reprocess a replay — reset it to 'new' so the parse job picks it up again
router.post('/replays/:replayId/reprocess', moderatorOrAdminMiddleware, globalRecalculationMiddleware, async (req: AuthRequest, res) => {
  try {
    const { replayId } = req.params;
    const { ranked_mode: rankedMode, tournament, tournament_name: tournamentName } = req.body || {};
    if (typeof rankedMode !== 'boolean' || typeof tournament !== 'boolean') {
      return res.status(400).json({ error: 'ranked_mode and tournament must be boolean values' });
    }
    const normalizedTournamentName = typeof tournamentName === 'string' ? tournamentName.trim() : '';
    if (tournament && (!normalizedTournamentName || normalizedTournamentName.length > 255)) {
      return res.status(400).json({ error: 'tournament_name is required and must be at most 255 characters for tournament replays' });
    }

    const replayResult = await query(
      `SELECT id, parse_status, match_id, replay_filename FROM replays WHERE id = ? AND deleted_at IS NULL`,
      [replayId]
    );
    if (replayResult.rows.length === 0) {
      return res.status(404).json({ error: 'Replay not found' });
    }

    const replay = replayResult.rows[0];

    if (replay.match_id) {
      return res.status(400).json({ error: 'Cannot reprocess a replay that already has a linked match' });
    }

    const allowedStatuses = ['error', 'failed', 'rejected', 'parsed', 'skipped', 'discarded'];
    if (!allowedStatuses.includes(replay.parse_status)) {
      return res.status(400).json({
        error: `Cannot reprocess replay with status '${replay.parse_status}'. Allowed: ${allowedStatuses.join(', ')}`
      });
    }

    await query(
      `UPDATE replays
       SET parse_status = 'new',
           parsed = 0,
           parse_error_message = NULL,
           parse_summary = NULL,
           reprocess_overrides = ?,
           integration_confidence = NULL,
           need_integration = 0,
           parsing_started_at = NULL,
           parsing_completed_at = NULL,
           updated_at = NOW()
       WHERE id = ?`,
      [JSON.stringify({
        rankedMode,
        tournament,
        tournamentName: normalizedTournamentName || null,
      }), replayId]
    );

    await logAuditEvent({
      event_type: 'REPLAY_REPROCESS_REQUESTED',
      user_id: req.userId,
      username: req.username,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: {
        replay_id: replayId,
        filename: replay.replay_filename,
        previous_status: replay.parse_status,
        reprocess_overrides: { ranked_mode: rankedMode, tournament, tournament_name: normalizedTournamentName || null },
      }
    });

    res.json({ status: 'success', message: 'Replay queued for reprocessing', replay_id: replayId });
  } catch (error) {
    console.error('Reprocess replay error:', error);
    res.status(500).json({ error: 'Failed to reprocess replay' });
  }
});

// ============================================================
// MAP PACKS MANAGEMENT
// ============================================================

interface MapPackInput {
  name?: unknown;
  description?: unknown;
  is_active?: unknown;
  map_ids?: unknown;
}

/** Validate and normalize a map pack mutation before opening a transaction. */
async function validateMapPackInput(input: MapPackInput): Promise<{
  name: string;
  description: string | null;
  isActive: number;
  mapIds: string[];
}> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (name.length < 2 || name.length > 100) throw new Error('MAP_PACK_NAME_INVALID');
  if (description.length > 500) throw new Error('MAP_PACK_DESCRIPTION_INVALID');
  if (!Array.isArray(input.map_ids)) throw new Error('MAP_PACK_MAPS_INVALID');
  const mapIds = [...new Set(input.map_ids.filter((value): value is string => typeof value === 'string' && value.length > 0))];
  if (mapIds.length === 0 || mapIds.length !== input.map_ids.length) throw new Error('MAP_PACK_MAPS_INVALID');
  const placeholders = mapIds.map(() => '?').join(', ');
  const maps = await query(`SELECT id FROM game_maps WHERE id IN (${placeholders})`, mapIds);
  if (maps.rows.length !== mapIds.length) throw new Error('MAP_PACK_MAPS_UNKNOWN');
  return {
    name,
    description: description || null,
    isActive: input.is_active === false || input.is_active === 0 ? 0 : 1,
    mapIds,
  };
}

function mapPackValidationResponse(error: any, res: any): boolean {
  const messages: Record<string, string> = {
    MAP_PACK_NAME_INVALID: 'Map pack name must contain between 2 and 100 characters',
    MAP_PACK_DESCRIPTION_INVALID: 'Map pack description cannot exceed 500 characters',
    MAP_PACK_MAPS_INVALID: 'Select at least one map without duplicate identifiers',
    MAP_PACK_MAPS_UNKNOWN: 'One or more selected maps do not exist',
  };
  if (!messages[error?.message]) return false;
  res.status(400).json({ error: messages[error.message] });
  return true;
}

/** Return active packs for the transient selector used by tournament setup. */
router.get('/map-packs/available', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const rankedOnly = req.query.ranked_only === 'true';
    const result = await query(
      `SELECT packs.id, packs.name, packs.description, maps.id AS map_id, maps.name AS map_name
       FROM map_packs packs
       JOIN map_pack_maps membership ON membership.map_pack_id = packs.id
       JOIN game_maps maps ON maps.id = membership.map_id
       WHERE packs.is_active = 1 AND maps.is_active = 1
         AND (? = 0 OR maps.is_ranked = 1)
       ORDER BY packs.name, membership.sort_order, maps.name`,
      [rankedOnly ? 1 : 0]
    );
    const packs = new Map<string, any>();
    for (const row of result.rows) {
      if (!packs.has(row.id)) packs.set(row.id, { id: row.id, name: row.name, description: row.description, maps: [] });
      packs.get(row.id).maps.push({ id: row.map_id, name: row.map_name });
    }
    return res.json([...packs.values()]);
  } catch (error) {
    console.error('Available map packs lookup failed:', error);
    return res.status(500).json({ error: 'Failed to load map packs' });
  }
});

/** Return map options to administrators and moderators editing pack membership. */
router.get('/map-packs/maps', moderatorOrAdminMiddleware, async (_req: AuthRequest, res) => {
  try {
    const result = await query(
      `SELECT id, name, is_active, is_ranked FROM game_maps ORDER BY is_active DESC, name`
    );
    return res.json(result.rows);
  } catch (error) {
    console.error('Map pack map lookup failed:', error);
    return res.status(500).json({ error: 'Failed to load maps for map packs' });
  }
});

router.get('/map-packs', moderatorOrAdminMiddleware, async (_req: AuthRequest, res) => {
  try {
    const [packResult, membershipResult] = await Promise.all([
      query(`SELECT id, name, description, is_active, created_at, updated_at FROM map_packs ORDER BY name`),
      query(
        `SELECT membership.map_pack_id, maps.id, maps.name, maps.is_active, maps.is_ranked
         FROM map_pack_maps membership
         JOIN game_maps maps ON maps.id = membership.map_id
         ORDER BY membership.map_pack_id, membership.sort_order, maps.name`
      ),
    ]);
    const memberships = new Map<string, any[]>();
    for (const row of membershipResult.rows) {
      memberships.set(row.map_pack_id, [...(memberships.get(row.map_pack_id) || []), {
        id: row.id, name: row.name, is_active: Boolean(row.is_active), is_ranked: Boolean(row.is_ranked),
      }]);
    }
    return res.json(packResult.rows.map((pack: any) => ({
      ...pack,
      is_active: Boolean(pack.is_active),
      maps: memberships.get(pack.id) || [],
    })));
  } catch (error) {
    console.error('Map pack lookup failed:', error);
    return res.status(500).json({ error: 'Failed to load map packs' });
  }
});

router.post('/map-packs', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const input = await validateMapPackInput(req.body || {});
    const id = uuidv4();
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        `INSERT INTO map_packs (id, name, description, is_active, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, input.name, input.description, input.isActive, req.userId, req.userId]
      );
      for (const [index, mapId] of input.mapIds.entries()) {
        await connection.execute(
          `INSERT INTO map_pack_maps (map_pack_id, map_id, sort_order) VALUES (?, ?, ?)`,
          [id, mapId, index + 1]
        );
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    await logAuditEvent({
      event_type: 'ADMIN_ACTION', user_id: req.userId, ip_address: getUserIP(req), user_agent: getUserAgent(req),
      details: { action: 'create_map_pack', map_pack_id: id, name: input.name, map_ids: input.mapIds },
    });
    return res.status(201).json({ id });
  } catch (error: any) {
    if (mapPackValidationResponse(error, res)) return;
    if (error?.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A map pack with this name already exists' });
    console.error('Map pack creation failed:', error);
    return res.status(500).json({ error: 'Failed to create map pack' });
  }
});

router.put('/map-packs/:mapPackId', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const input = await validateMapPackInput(req.body || {});
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [existing] = await connection.execute<any[]>(`SELECT id FROM map_packs WHERE id = ? FOR UPDATE`, [req.params.mapPackId]);
      if (!existing.length) throw new Error('MAP_PACK_NOT_FOUND');
      await connection.execute(
        `UPDATE map_packs SET name = ?, description = ?, is_active = ?, updated_by = ? WHERE id = ?`,
        [input.name, input.description, input.isActive, req.userId, req.params.mapPackId]
      );
      await connection.execute(`DELETE FROM map_pack_maps WHERE map_pack_id = ?`, [req.params.mapPackId]);
      for (const [index, mapId] of input.mapIds.entries()) {
        await connection.execute(
          `INSERT INTO map_pack_maps (map_pack_id, map_id, sort_order) VALUES (?, ?, ?)`,
          [req.params.mapPackId, mapId, index + 1]
        );
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    await logAuditEvent({
      event_type: 'ADMIN_ACTION', user_id: req.userId, ip_address: getUserIP(req), user_agent: getUserAgent(req),
      details: { action: 'update_map_pack', map_pack_id: req.params.mapPackId, name: input.name, map_ids: input.mapIds },
    });
    return res.json({ success: true });
  } catch (error: any) {
    if (error?.message === 'MAP_PACK_NOT_FOUND') return res.status(404).json({ error: 'Map pack not found' });
    if (mapPackValidationResponse(error, res)) return;
    if (error?.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A map pack with this name already exists' });
    console.error('Map pack update failed:', error);
    return res.status(500).json({ error: 'Failed to update map pack' });
  }
});

router.delete('/map-packs/:mapPackId', moderatorOrAdminMiddleware, async (req: AuthRequest, res) => {
  try {
    const result = await query(`SELECT id, name FROM map_packs WHERE id = ?`, [req.params.mapPackId]);
    if (!result.rows.length) return res.status(404).json({ error: 'Map pack not found' });
    await query(`DELETE FROM map_packs WHERE id = ?`, [req.params.mapPackId]);
    await logAuditEvent({
      event_type: 'ADMIN_ACTION', user_id: req.userId, ip_address: getUserIP(req), user_agent: getUserAgent(req),
      details: { action: 'delete_map_pack', map_pack_id: req.params.mapPackId, name: result.rows[0].name },
    });
    return res.json({ success: true });
  } catch (error) {
    console.error('Map pack deletion failed:', error);
    return res.status(500).json({ error: 'Failed to delete map pack' });
  }
});

// ============================================================
// MAPS MANAGEMENT
// ============================================================

/**
 * Group the active tournaments that selected each map or faction, keyed by
 * asset id, for the admin lists. "Active" matches getMapUsage/getFactionUsage
 * (not finished or cancelled), so the list shows exactly the tournaments that
 * turn a delete into a deactivation. Names come from the tournaments table,
 * the selection's stored asset name is not needed here.
 */
async function getActiveTournamentsByAsset(
  kind: 'map' | 'faction',
): Promise<Map<string, Array<{ id: string; name: string; status: string }>>> {
  const table = kind === 'map' ? 'tournament_unranked_maps' : 'tournament_unranked_factions';
  const column = kind === 'map' ? 'map_id' : 'faction_id';
  const result = await query(
    `SELECT DISTINCT sel.${column} AS asset_id, t.id, t.name, t.status
     FROM ${table} sel
     JOIN tournaments t ON t.id = sel.tournament_id
     WHERE t.status NOT IN ('finished', 'cancelled')
     ORDER BY t.name`,
  );
  const byAsset = new Map<string, Array<{ id: string; name: string; status: string }>>();
  for (const row of result.rows) {
    const list = byAsset.get(row.asset_id) || [];
    list.push({ id: row.id, name: row.name, status: row.status });
    byAsset.set(row.asset_id, list);
  }
  return byAsset;
}

/** Return active tournament references and related data counts for a map. */
async function getMapUsage(mapId: string, mapName: string): Promise<Record<string, number>> {
  const result = await query(
    `SELECT
       (SELECT COUNT(*) FROM tournaments t
        JOIN tournament_unranked_maps tum ON tum.tournament_id = t.id
        WHERE tum.map_id = ?
          AND t.status NOT IN ('finished', 'cancelled')) AS active_tournaments,
       (SELECT COUNT(*) FROM tournament_unranked_maps WHERE map_id = ?) AS tournament_selections,
       (SELECT COUNT(*) FROM matches WHERE map = ?) AS matches_count,
       (SELECT COUNT(*) FROM faction_map_statistics WHERE map_id = ?) AS statistics_count,
       (SELECT COUNT(*) FROM faction_map_statistics_history WHERE map_id = ?) AS statistics_history_count,
       (SELECT COUNT(*) FROM player_match_statistics WHERE map_id = ?) AS player_statistics_count,
       (SELECT COUNT(*) FROM balance_events WHERE map_id = ?) AS balance_events_count`,
    [mapId, mapId, mapName, mapId, mapId, mapId, mapId],
  );
  return Object.fromEntries(
    Object.entries(result.rows[0] || {}).map(([key, value]) => [key, Number(value)]),
  );
}

/** Return active tournament references and related data counts for a faction. */
async function getFactionUsage(factionId: string, factionName: string): Promise<Record<string, number>> {
  const result = await query(
    `SELECT
       (SELECT COUNT(*) FROM tournaments t
        JOIN tournament_unranked_factions tuf ON tuf.tournament_id = t.id
        WHERE tuf.faction_id = ?
          AND t.status NOT IN ('finished', 'cancelled')) AS active_tournaments,
       (SELECT COUNT(*) FROM tournament_unranked_factions WHERE faction_id = ?) AS tournament_selections,
       (SELECT COUNT(*) FROM matches WHERE winner_faction = ? OR loser_faction = ?) AS matches_count,
       (SELECT COUNT(*) FROM faction_map_statistics WHERE faction_id = ? OR opponent_faction_id = ?) AS statistics_count,
       (SELECT COUNT(*) FROM faction_map_statistics_history WHERE faction_id = ? OR opponent_faction_id = ?) AS statistics_history_count,
       (SELECT COUNT(*) FROM player_match_statistics WHERE faction_id = ? OR opponent_faction_id = ?) AS player_statistics_count,
       (SELECT COUNT(*) FROM balance_events WHERE faction_id = ?) AS balance_events_count`,
    // One group per subquery, in SQL order: the prepared statement rejects the
    // call (ER_WRONG_ARGUMENTS) when the count differs from the 11 placeholders.
    [
      factionId,                // active_tournaments
      factionId,                // tournament_selections
      factionName, factionName, // matches_count (matches store faction names)
      factionId, factionId,     // statistics_count
      factionId, factionId,     // statistics_history_count
      factionId, factionId,     // player_statistics_count
      factionId,                // balance_events_count
    ],
  );
  return Object.fromEntries(
    Object.entries(result.rows[0] || {}).map(([key, value]) => [key, Number(value)]),
  );
}

/** Whether any current or historical record still refers to the asset. */
function hasAssetUsage(usage: Record<string, number>): boolean {
  // Selections by finished tournaments do not block deletion: each selection
  // stores the asset name, so those tournaments still list it. Active
  // tournaments are counted separately and always block.
  return Object.entries(usage).some(([kind, count]) => kind !== 'tournament_selections' && count > 0);
}

/** Explain why an asset must be deactivated instead of physically deleted. */
function getUsageReason(usage: Record<string, number>): string {
  if (usage.active_tournaments > 0) return 'Used by an active tournament';
  return 'Referenced by historical matches, statistics, events, or tournament data';
}

// Get all maps
router.get('/maps', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const result = await query(`
      SELECT 
        id,
        name,
        is_active,
        is_ranked,
        created_at
      FROM game_maps
      ORDER BY created_at DESC
    `);
    const activeTournaments = await getActiveTournamentsByAsset('map');
    res.json(result.rows.map((row: any) => ({ ...row, active_tournaments: activeTournaments.get(row.id) || [] })));
  } catch (error) {
    console.error('Error fetching maps:', error);
    res.status(500).json({ error: 'Failed to fetch maps' });
  }
});

// Get map translations
router.get('/maps/:mapId/translations', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { mapId } = req.params;
    const result = await query(`
      SELECT * FROM map_translations
      WHERE map_id = ?
      ORDER BY language_code
    `, [mapId]);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching map translations:', error);
    res.status(500).json({ error: 'Failed to fetch translations' });
  }
});

// Create new map
router.post('/maps', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { name, description, language_code, is_active, is_ranked } = req.body;
    
    if (!name || !language_code) {
      return res.status(400).json({ error: 'Name and language_code are required' });
    }

    // Create map
    const mapId = uuidv4();
    await query(`
      INSERT INTO game_maps (id, name, is_active, is_ranked)
      VALUES (?, ?, ?, ?)
    `, [mapId, name, is_active === undefined ? 1 : (is_active ? 1 : 0), is_ranked === undefined ? 1 : (is_ranked ? 1 : 0)]);

    // Create translation
    await query(`
      INSERT INTO map_translations (id, map_id, language_code, name, description)
      VALUES (?, ?, ?, ?, ?)
    `, [uuidv4(), mapId, language_code, name, description || null]);

    const mapResult = await query(`
      SELECT id, name, is_active, is_ranked, created_at FROM game_maps WHERE id = ?
    `, [mapId]);
    await auditStaffAction(req, 'MAP_CREATED', {
      map_id: mapId, name, language_code,
      is_active: !!mapResult.rows[0]?.is_active, is_ranked: !!mapResult.rows[0]?.is_ranked,
    });
    res.json(mapResult.rows[0]);
  } catch (error) {
    console.error('Error creating map:', error);
    res.status(500).json({ error: 'Failed to create map' });
  }
});

// Update map status
router.patch('/maps/:mapId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { mapId } = req.params;
    const { is_active, is_ranked, name } = req.body;

    // Read the current state first so the audit event records the transition,
    // not only the requested values.
    const previous = await query('SELECT name, is_active, is_ranked FROM game_maps WHERE id = ?', [mapId]);
    if (previous.rows.length === 0) {
      return res.status(404).json({ error: 'Map not found' });
    }

    // The rename and its copy in tournament selections commit together.
    // Tournaments store the map name with each selection (see migration
    // 20261020_120000), so a rename reaches only tournaments that are not
    // finished: a correction applies where it still matters, while finished
    // tournaments keep the name they were played with.
    let renamedTournamentSelections = 0;
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(`
        UPDATE game_maps
        SET 
          is_active = COALESCE(?, is_active),
          is_ranked = COALESCE(?, is_ranked),
          name = COALESCE(?, name)
        WHERE id = ?
      `, [
        is_active !== undefined ? (is_active ? 1 : 0) : null,
        is_ranked !== undefined ? (is_ranked ? 1 : 0) : null,
        name || null,
        mapId
      ]);
      if (name && name !== previous.rows[0].name) {
        const [renamed] = await connection.execute<any>(
          `UPDATE tournament_unranked_maps sel
           JOIN tournaments t ON t.id = sel.tournament_id
           SET sel.map_name = ?
           WHERE sel.map_id = ? AND t.status NOT IN ('finished', 'cancelled')`,
          [name, mapId]
        );
        renamedTournamentSelections = renamed.affectedRows;
      }
      await connection.commit();
    } catch (transactionError) {
      await connection.rollback();
      throw transactionError;
    } finally {
      connection.release();
    }

    const result = await query(`
      SELECT id, name, is_active, is_ranked, created_at FROM game_maps WHERE id = ?
    `, [mapId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Map not found' });
    }

    const before = previous.rows[0];
    const after = result.rows[0];
    await auditStaffAction(req, 'MAP_UPDATED', {
      map_id: mapId,
      previous: { name: before.name, is_active: !!before.is_active, is_ranked: !!before.is_ranked },
      current: { name: after.name, is_active: !!after.is_active, is_ranked: !!after.is_ranked },
      renamed_tournament_selections: renamedTournamentSelections,
    });

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating map:', error);
    res.status(500).json({ error: 'Failed to update map' });
  }
});

// Add translation to existing map
router.post('/maps/:mapId/translations', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { mapId } = req.params;
    const { language_code, name, description } = req.body;

    if (!language_code || !name) {
      return res.status(400).json({ error: 'language_code and name are required' });
    }

    await query(`
      INSERT INTO map_translations (id, map_id, language_code, name, description)
      VALUES (?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        name = VALUES(name),
        description = VALUES(description),
        updated_at = CURRENT_TIMESTAMP
    `, [uuidv4(), mapId, language_code, name, description || null]);

    const result = await query(`
      SELECT id, map_id, language_code, name, description FROM map_translations WHERE map_id = ? AND language_code = ?
    `, [mapId, language_code]);
    await auditStaffAction(req, 'MAP_TRANSLATION_SAVED', { map_id: mapId, language_code, name });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error adding translation:', error);
    res.status(500).json({ error: 'Failed to add translation' });
  }
});

// Delete map
router.delete('/maps/:mapId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { mapId } = req.params;
    const mapResult = await query('SELECT id, name FROM game_maps WHERE id = ?', [mapId]);
    if (mapResult.rows.length === 0) {
      return res.status(404).json({ error: 'Map not found' });
    }

    const usage = await getMapUsage(mapId, mapResult.rows[0].name);
    if (hasAssetUsage(usage)) {
      await query('UPDATE game_maps SET is_active = 0 WHERE id = ?', [mapId]);
      await auditStaffAction(req, 'MAP_DEACTIVATED', { map_id: mapId, name: mapResult.rows[0].name, usage });
      return res.json({
        success: true,
        deactivated: true,
        message: `Map deactivated: ${getUsageReason(usage)}`,
        usage,
      });
    }

    await query('DELETE FROM map_translations WHERE map_id = ?', [mapId]);
    await query('DELETE FROM game_maps WHERE id = ?', [mapId]);
    await auditStaffAction(req, 'MAP_DELETED', { map_id: mapId, name: mapResult.rows[0].name });
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting map:', error);
    res.status(500).json({ error: 'Failed to delete map' });
  }
});

// ============================================================
// FACTIONS MANAGEMENT
// ============================================================

// Get all factions
router.get('/factions', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const result = await query(`
      SELECT 
        id,
        name,
        is_active,
        is_ranked,
        created_at
      FROM factions
      ORDER BY created_at DESC
    `);
    const activeTournaments = await getActiveTournamentsByAsset('faction');
    res.json(result.rows.map((row: any) => ({ ...row, active_tournaments: activeTournaments.get(row.id) || [] })));
  } catch (error) {
    console.error('Error fetching factions:', error);
    res.status(500).json({ error: 'Failed to fetch factions' });
  }
});

// Get faction translations
router.get('/factions/:factionId/translations', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { factionId } = req.params;
    const result = await query(`
      SELECT * FROM faction_translations
      WHERE faction_id = ?
      ORDER BY language_code
    `, [factionId]);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching faction translations:', error);
    res.status(500).json({ error: 'Failed to fetch translations' });
  }
});

// Create new faction
router.post('/factions', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { name, description, language_code, is_active, is_ranked } = req.body;
    
    if (!name || !language_code) {
      return res.status(400).json({ error: 'Name and language_code are required' });
    }

    // Create faction
    const factionId = uuidv4();
    await query(`
      INSERT INTO factions (id, name, is_active, is_ranked)
      VALUES (?, ?, ?, ?)
    `, [factionId, name, is_active === undefined ? 1 : (is_active ? 1 : 0), is_ranked === undefined ? 1 : (is_ranked ? 1 : 0)]);

    // Create translation
    await query(`
      INSERT INTO faction_translations (id, faction_id, language_code, name, description)
      VALUES (?, ?, ?, ?, ?)
    `, [uuidv4(), factionId, language_code, name, description || null]);

    const factionResult = await query(`
      SELECT id, name, is_active, is_ranked, created_at FROM factions WHERE id = ?
    `, [factionId]);
    await auditStaffAction(req, 'FACTION_CREATED', {
      faction_id: factionId, name, language_code,
      is_active: !!factionResult.rows[0]?.is_active, is_ranked: !!factionResult.rows[0]?.is_ranked,
    });
    res.json(factionResult.rows[0]);
  } catch (error) {
    console.error('Error creating faction:', error);
    res.status(500).json({ error: 'Failed to create faction' });
  }
});

// Update faction status
router.patch('/factions/:factionId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { factionId } = req.params;
    const { is_active, is_ranked, name } = req.body;

    // Read the current state first so the audit event records the transition,
    // not only the requested values.
    const previous = await query('SELECT name, is_active, is_ranked FROM factions WHERE id = ?', [factionId]);
    if (previous.rows.length === 0) {
      return res.status(404).json({ error: 'Faction not found' });
    }

    // The rename and its copy in tournament selections commit together.
    // Tournaments store the faction name with each selection (see migration
    // 20261020_120000), so a rename reaches only tournaments that are not
    // finished: a correction applies where it still matters, while finished
    // tournaments keep the name they were played with.
    let renamedTournamentSelections = 0;
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(`
        UPDATE factions
        SET 
          is_active = COALESCE(?, is_active),
          is_ranked = COALESCE(?, is_ranked),
          name = COALESCE(?, name)
        WHERE id = ?
      `, [
        is_active !== undefined ? (is_active ? 1 : 0) : null,
        is_ranked !== undefined ? (is_ranked ? 1 : 0) : null,
        name || null,
        factionId
      ]);
      if (name && name !== previous.rows[0].name) {
        const [renamed] = await connection.execute<any>(
          `UPDATE tournament_unranked_factions sel
           JOIN tournaments t ON t.id = sel.tournament_id
           SET sel.faction_name = ?
           WHERE sel.faction_id = ? AND t.status NOT IN ('finished', 'cancelled')`,
          [name, factionId]
        );
        renamedTournamentSelections = renamed.affectedRows;
      }
      await connection.commit();
    } catch (transactionError) {
      await connection.rollback();
      throw transactionError;
    } finally {
      connection.release();
    }

    const result = await query(`
      SELECT id, name, is_active, is_ranked, created_at FROM factions WHERE id = ?
    `, [factionId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Faction not found' });
    }

    const before = previous.rows[0];
    const after = result.rows[0];
    await auditStaffAction(req, 'FACTION_UPDATED', {
      faction_id: factionId,
      previous: { name: before.name, is_active: !!before.is_active, is_ranked: !!before.is_ranked },
      current: { name: after.name, is_active: !!after.is_active, is_ranked: !!after.is_ranked },
      renamed_tournament_selections: renamedTournamentSelections,
    });

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating faction:', error);
    res.status(500).json({ error: 'Failed to update faction' });
  }
});

// Add translation to existing faction
router.post('/factions/:factionId/translations', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { factionId } = req.params;
    const { language_code, name, description } = req.body;

    if (!language_code || !name) {
      return res.status(400).json({ error: 'language_code and name are required' });
    }

    await query(`
      INSERT INTO faction_translations (id, faction_id, language_code, name, description)
      VALUES (?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        name = VALUES(name),
        description = VALUES(description),
        updated_at = CURRENT_TIMESTAMP
    `, [uuidv4(), factionId, language_code, name, description || null]);

    const result = await query(`
      SELECT id, faction_id, language_code, name, description FROM faction_translations WHERE faction_id = ? AND language_code = ?
    `, [factionId, language_code]);
    await auditStaffAction(req, 'FACTION_TRANSLATION_SAVED', { faction_id: factionId, language_code, name });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error adding translation:', error);
    res.status(500).json({ error: 'Failed to add translation' });
  }
});

// Delete faction
router.delete('/factions/:factionId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    const { factionId } = req.params;
    const factionResult = await query('SELECT id, name FROM factions WHERE id = ?', [factionId]);
    if (factionResult.rows.length === 0) {
      return res.status(404).json({ error: 'Faction not found' });
    }

    const usage = await getFactionUsage(factionId, factionResult.rows[0].name);
    if (hasAssetUsage(usage)) {
      await query('UPDATE factions SET is_active = 0 WHERE id = ?', [factionId]);
      await auditStaffAction(req, 'FACTION_DEACTIVATED', { faction_id: factionId, name: factionResult.rows[0].name, usage });
      return res.json({
        success: true,
        deactivated: true,
        message: `Faction deactivated: ${getUsageReason(usage)}`,
        usage,
      });
    }

    await query('DELETE FROM faction_translations WHERE faction_id = ?', [factionId]);
    await query('DELETE FROM factions WHERE id = ?', [factionId]);
    await auditStaffAction(req, 'FACTION_DELETED', { faction_id: factionId, name: factionResult.rows[0].name });
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting faction:', error);
    res.status(500).json({ error: 'Failed to delete faction' });
  }
});

// ===== REBUILD BALANCE HISTORY =====
// Queue a full rebuild of the faction/map statistics history: every day from
// the first match to yesterday plus the balance-event boundaries (see
// rebuildFactionMapStatisticsHistory). It runs in the background because its
// duration grows with the history; the request is audited here and the job
// audits its outcome. Rejected with 409 while a global stats recalculation
// runs, since that job is rewriting match-derived data.
router.post('/recalculate-snapshots', authMiddleware, globalRecalculationMiddleware, async (req: AuthRequest, res) => {
  try {
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }

    let jobId: string;
    try {
      jobId = await enqueueBalanceHistoryRebuild(req.userId ?? null);
    } catch (enqueueError) {
      if (enqueueError instanceof BalanceSnapshotRecalculationInProgressError) {
        // A rejected concurrent request changed nothing, so it is not audited.
        return res.status(409).json({
          code: 'BALANCE_SNAPSHOT_RECALCULATION_IN_PROGRESS',
          error: enqueueError.message,
          jobId: await getActiveBalanceHistoryRebuildJobId(),
        });
      }
      throw enqueueError;
    }
    await auditStaffAction(req, 'BALANCE_HISTORY_REBUILD_QUEUED', { job_id: jobId });
    res.status(202).json({ message: 'Balance history rebuild queued', jobId, status: 'queued' });
  } catch (error) {
    console.error('🔴 ERROR queuing balance history rebuild:', error);
    res.status(500).json({ error: 'Failed to queue the balance history rebuild' });
  }
});

// Progress and result of a balance history rebuild.
router.get('/recalculate-snapshots/:jobId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access this resource' });
    }
    const job = await getBalanceHistoryRebuildJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Rebuild job not found' });
    res.json(job);
  } catch (error) {
    console.error('Error reading balance history rebuild job:', error);
    res.status(500).json({ error: 'Failed to read the rebuild job' });
  }
});

// Get player of the month (calculated at start of each month via cron job)
router.get('/player-of-month', async (req, res) => {
  try {
    console.log('🔍 GET /admin/player-of-month called');
    
    const now = new Date();
    const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const monthYearStr = prevMonthStart.toISOString().split('T')[0];
    
    console.log(`📊 Looking for month_year: ${monthYearStr}`);

    const result = await query(
      `SELECT player_id, nickname, elo_rating, ranking_position, elo_gained, positions_gained, month_year, calculated_at
       FROM player_of_month
       WHERE month_year = ?`,
      [monthYearStr]
    );

    console.log(`📊 Query returned ${result.rows.length} rows`);
    
    if (result.rows.length === 0) {
      console.log('⚠️ No player found, returning 404');
      return res.status(404).json({ error: 'No player of month data available' });
    }

    const playerData = result.rows[0];
    console.log(`✅ Returning player: ${playerData.nickname}`, playerData);
    res.json(playerData);
  } catch (error: any) {
    console.error('❌ Error in /player-of-month:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({
      error: 'Failed to fetch player of month'
    });
  }
});

// Manually trigger player of month calculation (admin only)
router.post('/calculate-player-of-month', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Verify admin status
    const adminResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (adminResult.rows.length === 0 || !adminResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Admin access required' });
    }

    // The ranking is derived from the statistics a global recalculation is
    // rewriting; computing it mid-rewrite would publish a wrong result. This is
    // also the manual recovery for the `player_of_month_failed` job warning.
    const activeRecalculationJobId = await getActiveGlobalStatsRecalculationJobId();
    if (activeRecalculationJobId) {
      return res.status(409).json({
        error: 'A global statistics recalculation is in progress. Calculate the player of the month after it completes.',
        jobId: activeRecalculationJobId,
      });
    }

    const { calculatePlayerOfMonth } = await import('../jobs/playerOfMonthJob.js');
    await calculatePlayerOfMonth();

    await auditStaffAction(req, 'PLAYER_OF_MONTH_CALCULATED');

    res.json({ message: 'Player of month calculation triggered successfully' });
  } catch (error) {
    console.error('Error calculating player of month:', error);
    res.status(500).json({
      error: 'Failed to calculate player of month'
    });
  }
});

// ============================================================================
// UNRANKED TOURNAMENTS ENDPOINTS
// ============================================================================

// Get all unranked factions
router.get('/unranked-factions', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Allow any authenticated user to view ALL factions (ranked and unranked)
    // for creating tournaments. Unranked tournaments can use any faction.
    const { search } = req.query;
    let query_str = `
      SELECT 
        f.id,
        f.name,
        f.is_ranked,
        f.created_at,
        COUNT(DISTINCT tuf.tournament_id) as used_in_tournaments
      FROM factions f
      LEFT JOIN tournament_unranked_factions tuf ON f.id = tuf.faction_id
      WHERE f.is_active = 1
    `;

    const params = [];
    if (search) {
      query_str += ` AND f.name LIKE ?`;
      params.push(`%${search}%`);
    }

    query_str += ` GROUP BY f.id ORDER BY f.created_at DESC`;

    const result = await query(query_str, params);
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('Error fetching unranked factions:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch unranked factions' });
  }
});

// Create new unranked faction (any authenticated user can create, always as unranked)
router.post('/unranked-factions', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { name } = req.body;

    if (!name || name.trim().length === 0 || name.length > 100) {
      return res.status(400).json({
        success: false,
        error: 'Faction name is required and must be 1-100 characters'
      });
    }

    // Check if faction name already exists
    const existing = await query(
      'SELECT id FROM factions WHERE LOWER(name) = LOWER(?)',
      [name]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'A faction with this name already exists'
      });
    }

    const newFactionId = uuidv4();
    await query(
      `INSERT INTO factions (id, name, is_active, is_ranked)
       VALUES (?, ?, 1, 0)`,
      [newFactionId, name]
    );
    // Any authenticated user may create unranked assets (tournament creators add
    // custom ones), so this records players as well as staff (finding 19).
    await auditStaffAction(req, 'UNRANKED_FACTION_CREATED', { faction_id: newFactionId, name });
    const result = await query(
      `SELECT id, name, is_ranked, created_at FROM factions WHERE id = ?`,
      [newFactionId]
    );

    res.status(201).json({
      success: true,
      data: result.rows[0]
    });
  } catch (error) {
    console.error('Error creating unranked faction:', error);
    res.status(500).json({ success: false, error: 'Failed to create unranked faction' });
  }
});

// Get faction usage (before delete)
router.get('/unranked-factions/:id/usage', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userResult = await query(
      'SELECT is_admin FROM users_extension WHERE id = ?',
      [req.userId]
    );
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }

    const { id } = req.params;

    // Get faction info
    const factionResult = await query(
      'SELECT id, name FROM factions WHERE id = ? AND is_ranked = 0',
      [id]
    );
    if (factionResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Faction not found' });
    }

    const faction = factionResult.rows[0];

    // Get active tournaments using this faction
    const activeTournaments = await query(
      `SELECT DISTINCT t.id, t.name, t.status
       FROM tournaments t
       JOIN tournament_unranked_factions tuf ON t.id = tuf.tournament_id
       WHERE tuf.faction_id = ?
       AND t.status NOT IN ('finished', 'cancelled')
       ORDER BY t.created_at DESC`,
      [id]
    );

    // Get completed tournaments using this faction
    const completedTournaments = await query(
      `SELECT DISTINCT t.id, t.name, t.status
       FROM tournaments t
       JOIN tournament_unranked_factions tuf ON t.id = tuf.tournament_id
       WHERE tuf.faction_id = ?
       AND t.status IN ('finished', 'cancelled')
       ORDER BY t.created_at DESC`,
      [id]
    );

    const total = activeTournaments.rows.length + completedTournaments.rows.length;
    const usage = await getFactionUsage(id, faction.name);

    res.json({
      success: true,
      data: {
        faction_id: faction.id,
        faction_name: faction.name,
        total_tournaments_using: total,
        active_tournaments: activeTournaments.rows,
        completed_tournaments: completedTournaments.rows,
        can_delete: !hasAssetUsage(usage),
        usage,
        reason:
          hasAssetUsage(usage) ? getUsageReason(usage) : 'No references found'
      }
    });
  } catch (error) {
    console.error('Error fetching faction usage:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch faction usage' });
  }
});

// Delete unranked faction (admin only, validates not in active tournaments)
router.delete('/unranked-factions/:id', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userResult = await query(
      'SELECT is_admin FROM users_extension WHERE id = ?',
      [req.userId]
    );
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }

    const { id } = req.params;

    // Check if faction exists
    const factionResult = await query(
      'SELECT id, name FROM factions WHERE id = ?',
      [id]
    );
    if (factionResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Faction not found' });
    }

    const usage = await getFactionUsage(id, factionResult.rows[0].name);
    if (hasAssetUsage(usage)) {
      await query('UPDATE factions SET is_active = 0 WHERE id = ?', [id]);
      await auditStaffAction(req, 'UNRANKED_FACTION_DEACTIVATED', { faction_id: id, name: factionResult.rows[0].name, usage });
      return res.json({
        success: true,
        deactivated: true,
        message: `Faction deactivated: ${getUsageReason(usage)}`,
        data: { usage },
      });
    }

    await query('DELETE FROM faction_translations WHERE faction_id = ?', [id]);
    await query('DELETE FROM factions WHERE id = ?', [id]);
    await auditStaffAction(req, 'UNRANKED_FACTION_DELETED', { faction_id: id, name: factionResult.rows[0].name });

    res.json({ success: true, message: 'Faction deleted successfully' });
  } catch (error) {
    console.error('Error deleting unranked faction:', error);
    res.status(500).json({ success: false, error: 'Failed to delete unranked faction' });
  }
});

// Get all unranked maps
router.get('/unranked-maps', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Allow any authenticated user to view ALL maps (ranked and unranked)
    // for creating tournaments. Unranked tournaments can use any map.
    const { search } = req.query;
    let query_str = `
      SELECT 
        m.id,
        m.name,
        m.is_ranked,
        m.created_at,
        COUNT(DISTINCT tum.tournament_id) as used_in_tournaments
      FROM game_maps m
      LEFT JOIN tournament_unranked_maps tum ON m.id = tum.map_id
      WHERE m.is_active = 1
    `;

    const params = [];
    if (search) {
      query_str += ` AND m.name LIKE ?`;
      params.push(`%${search}%`);
    }

    query_str += ` GROUP BY m.id ORDER BY m.created_at DESC`;

    const result = await query(query_str, params);
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('Error fetching unranked maps:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch unranked maps' });
  }
});

// Create new unranked map
// Create new unranked map (any authenticated user can create, always as unranked)
router.post('/unranked-maps', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { name } = req.body;

    if (!name || name.trim().length === 0 || name.length > 100) {
      return res.status(400).json({
        success: false,
        error: 'Map name is required and must be 1-100 characters'
      });
    }

    // Check if map name already exists
    const existing = await query(
      'SELECT id FROM game_maps WHERE LOWER(name) = LOWER(?)',
      [name]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'A map with this name already exists'
      });
    }

    const mapId = uuidv4();
    await query(
      `INSERT INTO game_maps (id, name, is_active, is_ranked)
       VALUES (?, ?, 1, 0)`,
      [mapId, name]
    );
    // Any authenticated user may create unranked assets (tournament creators add
    // custom ones), so this records players as well as staff (finding 19).
    await auditStaffAction(req, 'UNRANKED_MAP_CREATED', { map_id: mapId, name });

    const inserted = await query(
      'SELECT id, name, is_ranked, is_active, created_at FROM game_maps WHERE id = ?',
      [mapId]
    );

    res.status(201).json({
      success: true,
      data: inserted.rows[0]
    });
  } catch (error) {
    console.error('Error creating unranked map:', error);
    res.status(500).json({ success: false, error: 'Failed to create unranked map' });
  }
});

// Get map usage (before delete)
router.get('/unranked-maps/:id/usage', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userResult = await query(
      'SELECT is_admin FROM users_extension WHERE id = ?',
      [req.userId]
    );
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }

    const { id } = req.params;

    // Get map info
    const mapResult = await query(
      'SELECT id, name FROM game_maps WHERE id = ? AND is_ranked = 0',
      [id]
    );
    if (mapResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Map not found' });
    }

    const map = mapResult.rows[0];

    // Get active tournaments using this map
    const activeTournaments = await query(
      `SELECT DISTINCT t.id, t.name, t.status
       FROM tournaments t
       JOIN tournament_unranked_maps tum ON t.id = tum.tournament_id
       WHERE tum.map_id = ?
       AND t.status NOT IN ('finished', 'cancelled')
       ORDER BY t.created_at DESC`,
      [id]
    );

    // Get completed tournaments using this map
    const completedTournaments = await query(
      `SELECT DISTINCT t.id, t.name, t.status
       FROM tournaments t
       JOIN tournament_unranked_maps tum ON t.id = tum.tournament_id
       WHERE tum.map_id = ?
       AND t.status IN ('finished', 'cancelled')
       ORDER BY t.created_at DESC`,
      [id]
    );

    const total = activeTournaments.rows.length + completedTournaments.rows.length;
    const usage = await getMapUsage(id, map.name);

    res.json({
      success: true,
      data: {
        map_id: map.id,
        map_name: map.name,
        total_tournaments_using: total,
        active_tournaments: activeTournaments.rows,
        completed_tournaments: completedTournaments.rows,
        can_delete: !hasAssetUsage(usage),
        usage,
        reason:
          hasAssetUsage(usage) ? getUsageReason(usage) : 'No references found'
      }
    });
  } catch (error) {
    console.error('Error fetching map usage:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch map usage' });
  }
});

// Delete unranked map (admin only, validates not in active tournaments)
router.delete('/unranked-maps/:id', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userResult = await query(
      'SELECT is_admin FROM users_extension WHERE id = ?',
      [req.userId]
    );
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }

    const { id } = req.params;

    // Check if map exists
    const mapResult = await query(
      'SELECT id, name FROM game_maps WHERE id = ?',
      [id]
    );
    if (mapResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Map not found' });
    }

    const usage = await getMapUsage(id, mapResult.rows[0].name);
    if (hasAssetUsage(usage)) {
      await query('UPDATE game_maps SET is_active = 0 WHERE id = ?', [id]);
      await auditStaffAction(req, 'UNRANKED_MAP_DEACTIVATED', { map_id: id, name: mapResult.rows[0].name, usage });
      return res.json({
        success: true,
        deactivated: true,
        message: `Map deactivated: ${getUsageReason(usage)}`,
        data: { usage },
      });
    }

    await query('DELETE FROM map_translations WHERE map_id = ?', [id]);
    await query('DELETE FROM game_maps WHERE id = ?', [id]);
    await auditStaffAction(req, 'UNRANKED_MAP_DELETED', { map_id: id, name: mapResult.rows[0].name });

    res.json({ success: true, message: 'Map deleted successfully' });
  } catch (error) {
    console.error('Error deleting unranked map:', error);
    res.status(500).json({ success: false, error: 'Failed to delete unranked map' });
  }
});

// ============================================================================
// TEAM TOURNAMENT ENDPOINTS
// ============================================================================

// Get teams for a tournament
router.get('/tournaments/:id/teams', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;

    // Get tournament and verify organizer
    const tournResult = await query(
      'SELECT id, tournament_type, creator_id FROM tournaments WHERE id = ?',
      [id]
    );

    if (tournResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tournament not found' });
    }

    const tournament = tournResult.rows[0];

    if (tournament.tournament_type !== 'team') {
      return res.status(400).json({ success: false, error: 'This endpoint is for team tournaments only' });
    }

    // Verify user is tournament organizer
    if (!(await isTournamentOrganizer(id, req.userId!))) {
      return res.status(403).json({ success: false, error: 'Only tournament organizers can manage teams' });
    }

    // Get teams with members
    const teamsResult = await query(
      `SELECT 
        t.id, t.name, t.created_at,
        COUNT(DISTINCT tp.id) as member_count,
        COUNT(DISTINCT ts.id) as substitute_count
      FROM tournament_teams t
      LEFT JOIN tournament_participants tp ON t.id = tp.team_id AND tp.participation_status = 'accepted'
      LEFT JOIN team_substitutes ts ON t.id = ts.team_id
      WHERE t.tournament_id = ?
      GROUP BY t.id
      ORDER BY t.name`,
      [id]
    );

    // Get members for each team
    const teams = await Promise.all(teamsResult.rows.map(async (team) => {
      const membersResult = await query(
        `SELECT u.id, u.nickname, tp.team_position as position FROM tournament_participants tp
         JOIN users_extension u ON tp.user_id = u.id
         WHERE tp.team_id = ? AND tp.participation_status = 'accepted'
         ORDER BY tp.team_position`,
        [team.id]
      );

      const substitutesResult = await query(
        `SELECT u.id, u.nickname FROM team_substitutes ts
         JOIN users_extension u ON ts.player_id = u.id
         WHERE ts.team_id = ?
         ORDER BY ts.substitute_order`,
        [team.id]
      );

      return {
        ...team,
        members: membersResult.rows,
        substitutes: substitutesResult.rows
      };
    }));

    res.json({ success: true, data: teams });
  } catch (error) {
    console.error('Error fetching teams:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch teams' });
  }
});

/**
 * Check that a team belongs to the tournament named in the route.
 *
 * Organizer permission is checked against `:id`, so every team route must also
 * bind `:teamId` to that tournament; otherwise the organizer of any tournament
 * could change the rosters of teams in tournaments they do not organize.
 */
async function teamBelongsToTournament(teamId: string, tournamentId: string): Promise<boolean> {
  const result = await query(
    'SELECT 1 FROM tournament_teams WHERE id = ? AND tournament_id = ? LIMIT 1',
    [teamId, tournamentId]
  );
  return result.rows.length > 0;
}

// Create a team
router.post('/tournaments/:id/teams', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const { name } = req.body;

    if (!name || name.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Team name is required' });
    }

    // Get tournament and verify organizer
    const tournResult = await query(
      'SELECT id, tournament_type, creator_id FROM tournaments WHERE id = ?',
      [id]
    );

    if (tournResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tournament not found' });
    }

    const tournament = tournResult.rows[0];

    if (tournament.tournament_type !== 'team') {
      return res.status(400).json({ success: false, error: 'This endpoint is for team tournaments only' });
    }

    if (!(await isTournamentOrganizer(id, req.userId!))) {
      return res.status(403).json({ success: false, error: 'Only tournament organizers can create teams' });
    }

    // Create team
    const teamId = uuidv4();
    await query(
      `INSERT INTO tournament_teams (id, tournament_id, name, created_by)
       VALUES (?, ?, ?, ?)`,
      [teamId, id, name.trim(), req.userId]
    );

    const teamInserted = await query(
      'SELECT id, name, created_at FROM tournament_teams WHERE id = ?',
      [teamId]
    );

    await auditStaffAction(req, 'TEAM_CREATED', { tournament_id: id, team_id: teamId, team_name: name.trim() });

    res.json({ success: true, data: teamInserted.rows[0], message: 'Team created successfully' });
  } catch (error: any) {
    console.error('Error creating team:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, error: 'Team with this name already exists' });
    }
    res.status(500).json({ success: false, error: 'Failed to create team' });
  }
});

// Add member to team
router.post('/tournaments/:id/teams/:teamId/members', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id, teamId } = req.params;
    const { player_id, position } = req.body;

    if (!player_id || !position || ![1, 2].includes(position)) {
      return res.status(400).json({ success: false, error: 'Invalid player_id or position (must be 1 or 2)' });
    }

    // Verify organizer
    const tournResult = await query(
      'SELECT creator_id FROM tournaments WHERE id = ?',
      [id]
    );

    if (tournResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tournament not found' });
    }

    if (!(await isTournamentOrganizer(id, req.userId!))) {
      return res.status(403).json({ success: false, error: 'Only tournament organizers can add members' });
    }

    // Check if team exists and belongs to tournament
    const teamResult = await query(
      'SELECT id FROM tournament_teams WHERE id = ? AND tournament_id = ?',
      [teamId, id]
    );

    if (teamResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Team not found' });
    }

    // Add member with team position
    const newParticipantId = uuidv4();
    await query(
      `INSERT INTO tournament_participants (id, tournament_id, user_id, team_id, team_position, participation_status)
       VALUES (?, ?, ?, ?, ?, 'accepted')`,
      [newParticipantId, id, player_id, teamId, position]
    );

    await auditStaffAction(req, 'TEAM_MEMBER_ADDED', {
      tournament_id: id, team_id: teamId, player_id, position, participant_id: newParticipantId,
    });

    res.json({ success: true, message: 'Member added successfully' });
  } catch (error: any) {
    console.error('Error adding member:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ success: false, error: 'Player is already in this team or position is taken' });
    }
    res.status(500).json({ success: false, error: 'Failed to add member' });
  }
});

// Remove member from team
router.delete('/tournaments/:id/teams/:teamId/members/:playerId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id, teamId, playerId } = req.params;

    // Verify organizer
    const tournResult = await query(
      'SELECT creator_id FROM tournaments WHERE id = ?',
      [id]
    );

    if (tournResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tournament not found' });
    }

    if (!(await isTournamentOrganizer(id, req.userId!))) {
      return res.status(403).json({ success: false, error: 'Only tournament organizers can remove members' });
    }

    if (!(await teamBelongsToTournament(teamId, id))) {
      return res.status(404).json({ success: false, error: 'Team not found' });
    }

    // Remove member (mark as not participating instead of hard delete for history)
    const result = await query(
      `UPDATE tournament_participants 
       SET participation_status = 'replaced'
       WHERE id IN (
         SELECT id FROM tournament_participants 
         WHERE team_id = ? AND user_id = ? 
       ) LIMIT 1`,
      [teamId, playerId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Member not found in team' });
    }

    await auditStaffAction(req, 'TEAM_MEMBER_REMOVED', { tournament_id: id, team_id: teamId, player_id: playerId });

    res.json({ success: true, message: 'Member removed successfully' });
  } catch (error) {
    console.error('Error removing member:', error);
    res.status(500).json({ success: false, error: 'Failed to remove member' });
  }
});

// Add substitute to team
router.post('/tournaments/:id/teams/:teamId/substitutes', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id, teamId } = req.params;
    const { player_id } = req.body;

    if (!player_id) {
      return res.status(400).json({ success: false, error: 'player_id is required' });
    }

    // Verify organizer
    const tournResult = await query(
      'SELECT creator_id FROM tournaments WHERE id = ?',
      [id]
    );

    if (tournResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tournament not found' });
    }

    if (!(await isTournamentOrganizer(id, req.userId!))) {
      return res.status(403).json({ success: false, error: 'Only tournament organizers can add substitutes' });
    }

    if (!(await teamBelongsToTournament(teamId, id))) {
      return res.status(404).json({ success: false, error: 'Team not found' });
    }

    // Add substitute
    const orderResult = await query(
      'SELECT COALESCE(MAX(substitute_order), 0) + 1 AS next_order FROM team_substitutes WHERE team_id = ?',
      [teamId]
    );
    const nextOrder = orderResult.rows[0].next_order;

    const insertResult = await query(
      `INSERT IGNORE INTO team_substitutes (team_id, player_id, substitute_order)
       VALUES (?, ?, ?)`,
      [teamId, player_id, nextOrder]
    );

    // INSERT IGNORE turns a duplicate substitute into a no-op; only an actual
    // insert is a change worth auditing.
    if ((insertResult.rowCount ?? 0) > 0) {
      await auditStaffAction(req, 'TEAM_SUBSTITUTE_ADDED', { tournament_id: id, team_id: teamId, player_id });
    }

    res.json({ success: true, message: 'Substitute added successfully' });
  } catch (error) {
    console.error('Error adding substitute:', error);
    res.status(500).json({ success: false, error: 'Failed to add substitute' });
  }
});

// Delete substitute from team
router.delete('/tournaments/:id/teams/:teamId/substitutes/:playerId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id, teamId, playerId } = req.params;

    // Verify organizer
    const tournResult = await query(
      'SELECT creator_id FROM tournaments WHERE id = ?',
      [id]
    );

    if (tournResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tournament not found' });
    }

    if (!(await isTournamentOrganizer(id, req.userId!))) {
      return res.status(403).json({ success: false, error: 'Only tournament organizers can remove substitutes' });
    }

    if (!(await teamBelongsToTournament(teamId, id))) {
      return res.status(404).json({ success: false, error: 'Team not found' });
    }

    // Delete substitute
    const result = await query(
      'DELETE FROM team_substitutes WHERE team_id = ? AND player_id = ?',
      [teamId, playerId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Substitute not found' });
    }

    // Renumber remaining substitutes
    const remainingSubstitutes = await query(
      'SELECT id, player_id FROM team_substitutes WHERE team_id = ? ORDER BY substitute_order',
      [teamId]
    );

    for (let i = 0; i < remainingSubstitutes.rows.length; i++) {
      await query(
        'UPDATE team_substitutes SET substitute_order = ? WHERE id = ?',
        [i + 1, remainingSubstitutes.rows[i].id]
      );
    }

    await auditStaffAction(req, 'TEAM_SUBSTITUTE_REMOVED', { tournament_id: id, team_id: teamId, player_id: playerId });

    res.json({ success: true, message: 'Substitute removed successfully' });
  } catch (error) {
    console.error('Error removing substitute:', error);
    res.status(500).json({ success: false, error: 'Failed to remove substitute' });
  }
});

// Delete team
router.delete('/tournaments/:id/teams/:teamId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id, teamId } = req.params;

    // Verify organizer
    const tournResult = await query(
      'SELECT creator_id FROM tournaments WHERE id = ?',
      [id]
    );

    if (tournResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tournament not found' });
    }

    if (!(await isTournamentOrganizer(id, req.userId!))) {
      return res.status(403).json({ success: false, error: 'Only tournament organizers can delete teams' });
    }

    // A team cannot be removed after it has been assigned to a phase-engine game.
    // The deprecated team-match table is no longer part of the v2 model.
    const matchResult = await query(
      `SELECT COUNT(*) AS count
       FROM tournament_games games
       JOIN tournament_series series ON series.id = games.series_id
       JOIN tournament_phase_rounds rounds ON rounds.id = series.round_id
       JOIN tournament_phase_groups groups ON groups.id = rounds.group_id
       JOIN tournament_phases phases ON phases.id = groups.phase_id
       WHERE phases.tournament_id = ?
         AND (games.entry1_id IN (SELECT id FROM tournament_entries WHERE team_id = ?)
           OR games.entry2_id IN (SELECT id FROM tournament_entries WHERE team_id = ?))`,
      [id, teamId, teamId]
    );

    if (matchResult.rows[0].count > 0) {
      return res.status(400).json({ success: false, error: 'Cannot delete team with matches' });
    }

    // Read the name first: after the delete only the id would remain in the log.
    const teamNameResult = await query('SELECT name FROM tournament_teams WHERE id = ? AND tournament_id = ?', [teamId, id]);

    // Delete team
    const result = await query(
      'DELETE FROM tournament_teams WHERE id = ? AND tournament_id = ?',
      [teamId, id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Team not found' });
    }

    await auditStaffAction(req, 'TEAM_DELETED', { tournament_id: id, team_id: teamId, team_name: teamNameResult.rows[0]?.name ?? null });

    res.json({ success: true, message: 'Team deleted successfully' });
  } catch (error) {
    console.error('Error deleting team:', error);
    res.status(500).json({ success: false, error: 'Failed to delete team' });
  }
});

// ============================================================================
// MAINTENANCE MODE ENDPOINTS
// ============================================================================

/**
 * Get current maintenance mode status
 * Public endpoint - anyone can check if maintenance is active
 */
router.get('/maintenance-status', async (req, res) => {
  try {
    const status = await getSystemPauseStatus();
    res.json({
      maintenance_mode: status.maintenanceMode,
      global_recalculation_in_progress: Boolean(status.globalRecalculationJobId),
      global_recalculation_job_id: status.globalRecalculationJobId,
    });
  } catch (error) {
    console.error('Error fetching maintenance status:', error);
    res.status(500).json({ error: 'Failed to fetch maintenance status' });
  }
});

/**
 * Toggle maintenance mode
 * Admin only - enable/disable maintenance mode and log the change
 */
router.post('/toggle-maintenance', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can toggle maintenance mode' });
    }

    const { enable, reason } = req.body;

    // Validate input
    if (typeof enable !== 'boolean') {
      return res.status(400).json({ error: 'enable parameter must be a boolean' });
    }

    // Update maintenance mode setting
    await query(
      `UPDATE system_settings SET setting_value = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ? 
       WHERE setting_key = ?`,
      [enable ? 'true' : 'false', req.userId, 'maintenance_mode']
    );

    if (enable) {
      // Existing non-admin JWTs must remain unusable after maintenance ends.
      await invalidateNonAdminTokens();
    }

    // Get admin nickname for logging
    const adminUser = await query('SELECT nickname FROM users_extension WHERE id = ?', [req.userId]);
    const adminNickname = adminUser.rows[0]?.nickname || 'Unknown Admin';

    const action = enable ? 'ENABLED' : 'DISABLED';
    console.log(`✅ [MAINTENANCE MODE] ${action} by ${adminNickname}. Reason: ${reason || 'None provided'}`);

    // Log audit event
    await logAuditEvent({
      event_type: 'MAINTENANCE_MODE_TOGGLE',
      user_id: req.userId,
      username: adminNickname,
      ip_address: getUserIP(req),
      user_agent: getUserAgent(req),
      details: { action, reason: reason || null, enabled: enable }
    });

    res.json({
      success: true,
      maintenance_mode: enable,
      message: `Maintenance mode ${enable ? 'enabled' : 'disabled'}`,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error toggling maintenance mode:', error);
    res.status(500).json({ error: 'Failed to toggle maintenance mode' });
  }
});

/**
 * Get maintenance mode history/logs via audit log
 * Admin only
 */
router.get('/maintenance-logs', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Check if user is admin
    const userResult = await query('SELECT is_admin FROM users_extension WHERE id = ?', [req.userId]);
    if (userResult.rows.length === 0 || !userResult.rows[0].is_admin) {
      return res.status(403).json({ error: 'Only admins can access maintenance logs' });
    }

    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);

    // Get maintenance mode toggle events from audit log
    const result = await query(
      `SELECT 
        id,
        event_type,
        user_id,
        username,
        details,
        created_at
       FROM audit_logs
       WHERE event_type = ?
       ORDER BY created_at DESC
       LIMIT ?`,
      ['MAINTENANCE_MODE_TOGGLE', limit]
    );

    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching maintenance logs:', error);
    res.status(500).json({ error: 'Failed to fetch maintenance logs' });
  }
});

// Manage team member replacement (start process)
// Organizer initiates replacement of active member with a substitute
router.post('/tournaments/:id/teams/:teamId/replace-member', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id, teamId } = req.params;
    const { player_to_replace_id, new_player_nickname } = req.body;

    if (!player_to_replace_id || !new_player_nickname) {
      return res.status(400).json({ success: false, error: 'player_to_replace_id and new_player_nickname are required' });
    }

    // Verify organizer
    const tournResult = await query(
      'SELECT creator_id, status, tournament_mode FROM tournaments WHERE id = ?',
      [id]
    );

    if (tournResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tournament not found' });
    }

    const tournament = tournResult.rows[0];
    if (tournament.tournament_mode !== 'team') {
      return res.status(400).json({ success: false, error: 'Member replacement is only available for team tournaments' });
    }
    if (!['registration_closed', 'prepared', 'in_progress'].includes(tournament.status)) {
      return res.status(400).json({ success: false, error: 'Team members cannot be replaced in the current tournament status' });
    }

    if (!(await isTournamentOrganizer(id, req.userId!))) {
      return res.status(403).json({ success: false, error: 'Only tournament organizers can replace team members' });
    }

    // Verify team belongs to tournament
    const teamResult = await query(
      'SELECT id FROM tournament_teams WHERE id = ? AND tournament_id = ?',
      [teamId, id]
    );

    if (teamResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Team not found' });
    }

    // Verify player to replace exists and is active member
    const playerToReplaceResult = await query(
      `SELECT id FROM tournament_participants 
       WHERE id = ? AND team_id = ? AND participation_status = 'accepted' AND team_position IS NOT NULL`,
      [player_to_replace_id, teamId]
    );

    if (playerToReplaceResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Active team member not found' });
    }

    // Find new player by nickname
    const newPlayerResult = await query(
      'SELECT id FROM users_extension WHERE LOWER(nickname) = LOWER(?)',
      [new_player_nickname]
    );

    if (newPlayerResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Player not found' });
    }

    const new_player_id = newPlayerResult.rows[0].id;

    // Check if new player is already in tournament as active member
    const duplicateCheckResult = await query(
      `SELECT id FROM tournament_participants
       WHERE tournament_id = ? AND user_id = ?
         AND participation_status IN ('pending', 'accepted', 'unconfirmed', 'pending_replacement')`,
      [id, new_player_id]
    );

    if (duplicateCheckResult.rows.length > 0) {
      return res.status(400).json({ success: false, error: 'Player is already participating in tournament' });
    }

    // Create new tournament_participants record with unconfirmed status
    // and link it to the player being replaced via requested_replacement_of_id
    const newParticipantId = uuidv4();
    const playerToReplaceParticipantId = playerToReplaceResult.rows[0].id;
    
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [replacementUpdate] = await connection.execute<any>(
        `UPDATE tournament_participants
         SET participation_status = 'pending_replacement'
         WHERE id = ? AND team_id = ? AND participation_status = 'accepted'`,
        [playerToReplaceParticipantId, teamId]
      );
      if (replacementUpdate.affectedRows !== 1) {
        throw new Error('Team member already has a pending replacement');
      }

      await connection.execute(
        `INSERT INTO tournament_participants
         (id, tournament_id, user_id, team_id, team_position, participation_status, requested_replacement_of_id, created_at)
         VALUES (?, ?, ?, ?, NULL, 'unconfirmed', ?, NOW())`,
        [newParticipantId, id, new_player_id, teamId, playerToReplaceParticipantId]
      );
      await connection.commit();
    } catch (replacementError) {
      await connection.rollback();
      throw replacementError;
    } finally {
      connection.release();
    }

    await auditStaffAction(req, 'TEAM_MEMBER_REPLACEMENT_REQUESTED', {
      tournament_id: id,
      team_id: teamId,
      replaced_participant_id: playerToReplaceParticipantId,
      new_player_id,
      new_participant_id: newParticipantId,
    });

    res.json({ 
      success: true, 
      message: 'Replacement initiated. Awaiting substitute confirmation.',
      participantId: newParticipantId
    });
  } catch (error) {
    console.error('Error initiating member replacement:', error);
    res.status(500).json({ success: false, error: 'Failed to initiate replacement' });
  }
});

/**
 * Cancel a member replacement the invited player has not confirmed.
 * `participantId` is the outgoing member, who becomes an accepted member again
 * in the same position. The invited player's row is deleted rather than marked,
 * because (tournament, user) is unique and the same player may be invited again.
 *
 * The outgoing member's row is locked first, as the confirmation does, so a
 * simultaneous confirmation and cancellation cannot both succeed.
 */
router.delete('/tournaments/:id/teams/:teamId/replace-member/:participantId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { id, teamId, participantId } = req.params;
    const tournResult = await query('SELECT status FROM tournaments WHERE id = ?', [id]);
    if (tournResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Tournament not found' });
    }
    if (!(await isTournamentOrganizer(id, req.userId!))) {
      return res.status(403).json({ success: false, error: 'Only tournament organizers can cancel a team member replacement' });
    }
    if (!['registration_closed', 'prepared', 'in_progress'].includes(tournResult.rows[0].status)) {
      return res.status(400).json({ success: false, error: 'Team members cannot be replaced in the current tournament status' });
    }

    const connection = await pool.getConnection();
    let invitedUserIds: string[];
    try {
      await connection.beginTransaction();
      const [outgoing] = await connection.execute<any[]>(
        `SELECT participation_status FROM tournament_participants
         WHERE id = ? AND tournament_id = ? AND team_id = ? FOR UPDATE`,
        [participantId, id, teamId]
      );
      if (outgoing[0]?.participation_status !== 'pending_replacement') {
        await connection.rollback();
        return res.status(409).json({ success: false, error: 'This team member has no replacement awaiting confirmation' });
      }
      const [invited] = await connection.execute<any[]>(
        `SELECT id, user_id FROM tournament_participants
         WHERE requested_replacement_of_id = ? AND participation_status = 'unconfirmed' FOR UPDATE`,
        [participantId]
      );
      invitedUserIds = invited.map(row => row.user_id);
      await connection.execute(
        `DELETE FROM tournament_participants
         WHERE requested_replacement_of_id = ? AND participation_status = 'unconfirmed'`,
        [participantId]
      );
      await connection.execute(
        `UPDATE tournament_participants SET participation_status = 'accepted' WHERE id = ?`,
        [participantId]
      );
      await connection.commit();
    } catch (cancelError) {
      await connection.rollback();
      throw cancelError;
    } finally {
      connection.release();
    }

    await auditStaffAction(req, 'TEAM_MEMBER_REPLACEMENT_CANCELLED', {
      tournament_id: id,
      team_id: teamId,
      participant_id: participantId,
      invited_user_ids: invitedUserIds,
    });
    return res.json({ success: true });
  } catch (error) {
    console.error('Error cancelling member replacement:', error);
    return res.status(500).json({ success: false, error: 'Failed to cancel the replacement' });
  }
});

// Get system settings
router.get('/system-settings', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const result = await query(
      `SELECT id, setting_key, setting_value, description, created_at, updated_at, updated_by
       FROM system_settings
       ORDER BY setting_key`
    );

    res.json(result.rows || []);
  } catch (error) {
    console.error('Error fetching system settings:', error);
    res.status(500).json({ error: 'Failed to fetch system settings' });
  }
});

// Update system setting
router.put('/system-settings/:setting_key', authMiddleware, adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { setting_key } = req.params;
    const { setting_value } = req.body;

    if (!setting_value && setting_value !== '0' && setting_value !== 'false') {
      return res.status(400).json({ error: 'setting_value is required' });
    }

    // The default theme is read by every page load, so only values the
    // frontend can render are accepted for it.
    if (setting_key === DEFAULT_THEME_SETTING_KEY && !isSupportedTheme(setting_value)) {
      return res.status(400).json({ error: 'Unsupported theme' });
    }

    const ip = getUserIP(req);

    // Get the current value before updating
    const currentResult = await query(
      `SELECT setting_value FROM system_settings WHERE setting_key = ?`,
      [setting_key]
    );

    if (!currentResult || (currentResult as any).rows.length === 0) {
      return res.status(404).json({ error: 'Setting not found' });
    }

    const oldValue = (currentResult as any).rows[0].setting_value;

    // Update the setting
    const result = await query(
      `UPDATE system_settings 
       SET setting_value = ?, updated_at = NOW(), updated_by = ?
       WHERE setting_key = ?`,
      [String(setting_value), req.userId, setting_key]
    );

    if ((result as any).affectedRows === 0) {
      return res.status(404).json({ error: 'Failed to update setting' });
    }

    // Log audit event with before/after values
    await logAuditEvent({
      event_type: 'ADMIN_ACTION',
      user_id: req.userId,
      ip_address: ip,
      user_agent: getUserAgent(req),
      details: { 
        action: 'SYSTEM_SETTING_UPDATED',
        setting_key, 
        old_value: oldValue,
        new_value: setting_value
      }
    });

    res.json({ 
      success: true, 
      message: `Setting "${setting_key}" updated successfully`,
      setting_key,
      setting_value,
      old_value: oldValue
    });
  } catch (error) {
    console.error('Error updating system setting:', error);
    res.status(500).json({ error: 'Failed to update system setting' });
  }
});

export default router;
