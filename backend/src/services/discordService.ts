import axios from 'axios';
import { getDiscordMode, isSimulatedThreadId, simulatedThreadId } from '../config/discordMode.js';

const DISCORD_API_URL = 'https://discord.com/api/v10';
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const FORUM_CHANNEL_ID = process.env.DISCORD_FORUM_CHANNEL_ID; // ID of the forum channel "tournaments"

// Log Discord status on module load
console.log(`🔔 Discord Service: ${getDiscordMode()} (DISCORD_ENABLED=${process.env.DISCORD_ENABLED || 'not set'})`);

/** Payload shape accepted by Discord for an embed used by this service. */
interface DiscordEmbed {
  title: string;
  description?: string;
  color?: number;
  fields?: Array<{
    name: string;
    value: string;
    inline?: boolean;
  }>;
  footer?: {
    text: string;
  };
  timestamp?: string;
}

/** Message body accepted by the Discord channel-message endpoint. */
interface DiscordMessage {
  content?: string;
  embeds?: DiscordEmbed[];
}

/**
 * End a message with a link on its own line. Only the text is shortened to
 * respect the limit: a cut URL would lead players to a missing page.
 */
export function appendLinkLine(text: string, url: string, maxLength: number): string {
  const linkLine = `\n${url}`;
  return `${text.slice(0, maxLength - linkLine.length)}${linkLine}`;
}

/**
 * Write a message to the log as a reader would see it in Discord. It is plain
 * text instead of JSON because the point of simulate mode is to review the
 * wording, and JSON escapes every line break. Mentions and Discord timestamps
 * stay in their raw `<@id>` and `<t:...>` form.
 */
function logSimulatedMessage(destination: string, message: DiscordMessage): void {
  const lines = [`🧪 [DISCORD SIMULATE] Not sent. Destination: ${destination}`];
  if (message.content) lines.push(message.content);
  for (const embed of message.embeds || []) {
    lines.push(`[${embed.title}]`);
    if (embed.description) lines.push(embed.description);
    for (const field of embed.fields || []) lines.push(`${field.name}: ${field.value}`);
    if (embed.footer) lines.push(`(${embed.footer.text})`);
  }
  console.log(lines.join('\n').replace(/\n/g, '\n   | '));
}

class DiscordService {
  private headers = {
    Authorization: `Bot ${BOT_TOKEN}`,
    'Content-Type': 'application/json',
  };

  /**
   * Normalize user-authored text while preserving the line breaks and Markdown
   * that make tournament descriptions and rules readable in Discord embeds.
   * Public broadcast mentions are neutralized so rules cannot ping everyone.
   */
  private toDiscordSafeText(input: string | undefined, maxLength: number): string {
    if (!input) return '';
    const normalized = input
      // Remove Markdown image syntax while preserving the image's accessible alt text.
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1')
      // Remove Markdown link destinations while preserving the visible link text.
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
      // Normalize Windows and legacy carriage-return line endings to Unix-style newlines.
      .replace(/\r\n?/g, '\n')
      // Remove trailing spaces and tabs from each line without changing internal spacing.
      .replace(/[ \t]+\n/g, '\n')
      // Collapse excessive blank lines so paragraphs remain readable within Discord embeds.
      .replace(/\n{3,}/g, '\n\n')
      // Break the @everyone mention token so user-authored text cannot notify the entire server.
      .replace(/@everyone\b/g, '@\u200beveryone')
      // Break the @here mention token so user-authored text cannot notify online members.
      .replace(/@here\b/g, '@\u200bhere')
      .trim();

    if (!normalized) return '';
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, maxLength - 1)}…`;
  }

  /** Combine the optional tournament description and rules into one embed-safe block. */
  private buildCombinedTournamentText(
    description: string | undefined,
    rulesMarkdown: string | undefined,
    maxLength: number
  ): string {
    const descriptionText = this.toDiscordSafeText(description, 3000);
    const rulesText = this.toDiscordSafeText(rulesMarkdown, 3000);
    const parts: string[] = [];

    if (descriptionText) {
      parts.push(`**Description**\n${descriptionText}`);
    }

    if (rulesText) {
      parts.push(`**Rules**\n${rulesText}`);
    }

    const combined = parts.join('\n\n');
    if (!combined) return '';
    if (combined.length <= maxLength) return combined;

    // Prefer ending at a line boundary so a rule is not cut in the middle.
    const truncated = combined.slice(0, maxLength - 1);
    const lastLineBreak = truncated.lastIndexOf('\n');
    const safeCut = lastLineBreak > maxLength * 0.6 ? lastLineBreak : truncated.length;
    return `${truncated.slice(0, safeCut).trimEnd()}…`;
  }

  /** Format the UTC planned start using Discord's viewer-localized timestamp syntax. */
  private formatScheduledStart(value: string | Date | null | undefined): string {
    if (!value) return 'Not scheduled';

    // Tournament DATETIME values are persisted in UTC even though MariaDB does
    // not retain a timezone suffix. Add it when a raw SQL string is returned.
    // Detect a MariaDB DATETIME value without timezone metadata before treating it as UTC.
    const normalized = typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
      ? `${value.replace(' ', 'T')}Z`
      : value;
    const date = new Date(normalized);
    if (Number.isNaN(date.getTime())) return 'Not scheduled';

    const unixSeconds = Math.floor(date.getTime() / 1000);
    return `<t:${unixSeconds}:F> (<t:${unixSeconds}:R>)`;
  }

  /**
   * Create the Discord thread that becomes the tournament's discussion space.
   * @param tournamentId Application tournament ID used for logging.
   * @param tournamentName Name used in the Discord thread title.
   * @param tournamentType Readable tournament type shown in the title (see describeTournamentType).
   * @param tournamentUrl Tournament page URL, always the last line of the first message.
   * @param organizersDisplay Optional organizer text for the first message.
   * @param description Optional tournament description.
   * @param rulesMarkdown Optional tournament rules.
   * @param scheduledStartAt Optional planned start, displayed in each viewer's timezone.
   * @returns The Discord thread ID (a simulated one in simulate mode), or an
   * empty string when publishing is skipped or fails.
   */
  async createTournamentThread(
    tournamentId: string,
    tournamentName: string,
    tournamentType: string,
    tournamentUrl: string,
    organizersDisplay?: string,
    description?: string,
    rulesMarkdown?: string,
    scheduledStartAt?: string | Date | null
  ): Promise<string> {
    const mode = getDiscordMode();
    if (mode === 'disabled') {
      console.log(`⏭️  Discord disabled (DISCORD_ENABLED=${process.env.DISCORD_ENABLED}). Skipping thread creation.`);
      return '';
    }
    if (mode === 'live' && (!FORUM_CHANNEL_ID || !BOT_TOKEN)) {
      console.warn('Discord credentials not configured, skipping thread creation');
      return '';
    }

    try {
      const threadName = `${tournamentName} [${tournamentType}]`.substring(0, 100);
      const organizers = organizersDisplay || 'Unknown';
      const combinedTournamentText = this.buildCombinedTournamentText(description, rulesMarkdown, 1150);
      const combinedLine = combinedTournamentText ? `\n\n${combinedTournamentText}` : '';
      const scheduledStart = this.formatScheduledStart(scheduledStartAt);
      const content = `**🎮 ${threadName}**\n\nOrganizers: **${organizers}**\nPlanned start: ${scheduledStart}${combinedLine}\n\nDiscussions and updates will be posted here.`;
      const payload = {
        name: threadName,
        auto_archive_duration: 10080, // 7 days
        message: {
          content: appendLinkLine(content, tournamentUrl, 1900),
        },
      };

      if (mode === 'simulate') {
        logSimulatedMessage(`new forum thread "${payload.name}"`, payload.message);
        return simulatedThreadId(tournamentId);
      }

      console.log(`📤 Sending to Discord - Channel: ${FORUM_CHANNEL_ID}, Payload:`, JSON.stringify(payload));

      const response = await axios.post(
        `${DISCORD_API_URL}/channels/${FORUM_CHANNEL_ID}/threads`,
        payload,
        { headers: this.headers }
      );

      const threadId = response.data.id;
      console.log(`✅ Thread created for tournament ${tournamentId}: ${threadId}`);
      return threadId;
    } catch (error: any) {
      console.error('❌ Error creating Discord thread:', error.response?.data || error.message);
      if (error.response?.data?.errors) {
        console.error('Discord error details:', JSON.stringify(error.response.data.errors, null, 2));
      }
      return '';
    }
  }

  /**
   * Publish an embed or content message to a Discord channel or tournament thread.
   * @param channelOrThreadId Discord channel or thread ID receiving the message.
   * @param message Discord content and/or embeds to publish.
   * @returns `true` when Discord accepts the message or it is simulated; otherwise `false`.
   */
  async publishDiscordMessage(
    channelOrThreadId: string,
    message: DiscordMessage
  ): Promise<boolean> {
    const mode = getDiscordMode();
    if (mode === 'disabled') {
      console.log(`⏭️  Discord disabled (DISCORD_ENABLED=${process.env.DISCORD_ENABLED}). Skipping message publish.`);
      return false;
    }
    if (mode === 'simulate') {
      logSimulatedMessage(channelOrThreadId, message);
      return true;
    }
    if (isSimulatedThreadId(channelOrThreadId)) {
      console.log(`⏭️  ${channelOrThreadId} was created in simulate mode and does not exist in Discord. Skipping message publish.`);
      return false;
    }
    if (!BOT_TOKEN || !channelOrThreadId) {
      return false;
    }

    try {
      await axios.post(
        `${DISCORD_API_URL}/channels/${channelOrThreadId}/messages`,
        message,
        { headers: this.headers }
      );
      return true;
    } catch (error) {
      console.error('Error publishing Discord message:', error);
      return false;
    }
  }

  /**
   * Publish the initial tournament details after its Discord thread is created.
   * @returns Whether the initial message was published successfully.
   */
  async postTournamentCreated(
    threadId: string,
    tournamentName: string,
    tournamentType: string,
    description: string,
    organizers: string,
    maxParticipants: number | null,
    rulesMarkdown?: string,
    scheduledStartAt?: string | Date | null
  ): Promise<boolean> {
    const combinedTournamentText = this.buildCombinedTournamentText(description, rulesMarkdown, 3800);
    const embed: DiscordEmbed = {
      title: `🎮 ${tournamentName}`,
      description: combinedTournamentText || undefined,
      color: 0x3498db, // Blue
      fields: [
        {
          name: 'Tournament Type',
          value: tournamentType,
          inline: true,
        },
        {
          name: 'Organizers',
          value: organizers,
          inline: true,
        },
        {
          name: 'Max Participants',
          value: maxParticipants ? `${maxParticipants}` : 'Unlimited',
          inline: true,
        },
        {
          name: 'Status',
          value: '🔓 Registration Open',
          inline: true,
        },
        {
          name: 'Planned Start',
          value: this.formatScheduledStart(scheduledStartAt),
          inline: false,
        },
      ],
      footer: {
        text: 'Tournament created',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish a notification when a player requests to join the tournament.
   * @returns Whether the participant message was published successfully.
   */
  async postPlayerRegistered(
    threadId: string,
    playerNickname: string,
    currentCount: number,
    maxParticipants: number | null
  ): Promise<boolean> {
    const participantInfo = maxParticipants
      ? `${currentCount}/${maxParticipants}`
      : `${currentCount}`;

    const embed: DiscordEmbed = {
      title: `✅ New Participant`,
      description: `**${playerNickname}** has registered for the tournament.`,
      color: 0x3498db,
      fields: [
        {
          name: 'Participants',
          value: participantInfo,
          inline: true,
        },
      ],
      footer: {
        text: 'Participant registered',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish a notification when an organizer accepts a participant.
   * @returns Whether the acceptance message was published successfully.
   */
  async postPlayerAccepted(
    threadId: string,
    playerNickname: string,
    totalAccepted: number
  ): Promise<boolean> {
    const embed: DiscordEmbed = {
      title: `👤 Participant Accepted`,
      description: `**${playerNickname}** has been accepted to the tournament.`,
      color: 0x27ae60, // Dark green
      fields: [
        {
          name: 'Total Accepted',
          value: `${totalAccepted}`,
          inline: true,
        },
      ],
      footer: {
        text: 'Participant accepted',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish a notification when tournament registration closes.
   * @returns Whether the registration-closed message was published successfully.
   */
  async postRegistrationClosed(
    threadId: string,
    totalParticipants: number,
    scheduledStartAt?: string | Date | null
  ): Promise<boolean> {
    const embed: DiscordEmbed = {
      title: `🔒 Registration Closed`,
      description: `Registration has been closed.`,
      color: 0xe74c3c, // Red
      fields: [
        {
          name: 'Total Participants',
          value: `${totalParticipants}`,
          inline: true,
        },
        {
          name: 'Planned Start',
          value: this.formatScheduledStart(scheduledStartAt),
          inline: true,
        },
      ],
      footer: {
        text: 'Registration closed',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /** Publish any addition, change, or removal of the planned tournament start. */
  async postScheduledStartChanged(
    threadId: string,
    tournamentName: string,
    previousStart: string | Date | null | undefined,
    scheduledStart: string | Date | null | undefined
  ): Promise<boolean> {
    const embed: DiscordEmbed = {
      title: '📅 Planned Start Updated',
      description: `The planned start for **${tournamentName}** has changed.`,
      color: 0x3498db,
      fields: [
        {
          name: 'Previous',
          value: this.formatScheduledStart(previousStart),
          inline: false,
        },
        {
          name: 'New',
          value: this.formatScheduledStart(scheduledStart),
          inline: false,
        },
      ],
      footer: {
        text: 'Tournament schedule updated',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish the tournament-start notification with participant and round counts.
   * @returns Whether the tournament-start message was published successfully.
   */
  async postTournamentStarted(
    threadId: string,
    tournamentName: string,
    totalParticipants: number,
    totalRounds: number
  ): Promise<boolean> {
    const embed: DiscordEmbed = {
      title: `🚀 Tournament Started!`,
      description: `**${tournamentName}** has begun.`,
      color: 0xf39c12, // Orange
      fields: [
        {
          name: 'Participants',
          value: `${totalParticipants}`,
          inline: true,
        },
        {
          name: 'Total Rounds',
          value: `${totalRounds}`,
          inline: true,
        },
      ],
      footer: {
        text: 'Tournament started',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish the opening of one tournament round and its deadline.
   * @returns Whether the round-start message was published successfully.
   */
  async postRoundStarted(
    threadId: string,
    roundNumber: number,
    matchesCount: number,
    endDate: string
  ): Promise<boolean> {
    const embed: DiscordEmbed = {
      title: `⏱️ Round ${roundNumber} Started`,
      description: `Round ${roundNumber} has begun.`,
      color: 0x9b59b6, // Purple
      fields: [
        {
          name: 'Matches',
          value: `${matchesCount}`,
          inline: true,
        },
        {
          name: 'Deadline',
          value: endDate,
          inline: true,
        },
      ],
      footer: {
        text: `Round ${roundNumber}`,
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish the pairings generated for a tournament round.
   * @returns Whether the pairings message was published successfully.
   */
  async postMatchups(
    threadId: string,
    roundNumber: number,
    matchups: Array<{ player1: string; player2: string }>
  ): Promise<boolean> {
    const matchupText = matchups
      .map((m, i) => `${i + 1}. **${m.player1}** vs **${m.player2}**`)
      .join('\n');

    const embed: DiscordEmbed = {
      title: `🎲 Round ${roundNumber} Matchups`,
      description: matchupText || 'No matchups',
      color: 0x34495e, // Dark gray
      footer: {
        text: `Round ${roundNumber}`,
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish that a league has started with all rounds open simultaneously.
   * @returns Whether the league-start message was published successfully.
   */
  async postLeagueStarted(
    threadId: string,
    totalRounds: number,
    totalMatches: number
  ): Promise<boolean> {
    const embed: DiscordEmbed = {
      title: `🏁 League Started — All Rounds Open`,
      description: `All **${totalRounds}** rounds are open simultaneously. Players can play matches from any round in any order.`,
      color: 0x9b59b6, // Purple
      fields: [
        {
          name: 'Total Rounds',
          value: `${totalRounds}`,
          inline: true,
        },
        {
          name: 'Total Matches',
          value: `${totalMatches}`,
          inline: true,
        },
      ],
      footer: {
        text: 'Good luck to all participants!',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish league standings after a round has completed.
   * @returns Whether the standings message was published successfully.
   */
  async postLeagueRoundCompleted(
    threadId: string,
    roundNumber: number,
    totalRounds: number,
    standings: Array<{ nickname: string; points: number; wins: number; losses: number }>
  ): Promise<boolean> {
    const standingsText = standings
      .slice(0, 15) // Discord embed limit
      .map((p, i) => `**${i + 1}.** ${p.nickname} — ${p.points} pts (${p.wins}W-${p.losses}L)`)
      .join('\n');

    const embed: DiscordEmbed = {
      title: `✅ Round ${roundNumber}/${totalRounds} Completed`,
      description: standingsText || 'No standings available',
      color: 0x27ae60, // Dark green
      fields: [
        {
          name: 'Rounds remaining',
          value: `${totalRounds - roundNumber}`,
          inline: true,
        },
      ],
      footer: {
        text: `Standings after Round ${roundNumber}`,
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish the current standings after a player or team is eliminated.
   * @returns Whether the elimination message was published successfully.
   */
  async postEliminatedFromTournament(
    threadId: string,
    tournamentName: string,
    eliminatedName: string,
    standings: Array<{ nickname: string; points: number; wins: number; losses: number }>
  ): Promise<boolean> {
    const standingsText = standings
      .slice(0, 15)
      .map((p, i) => `**${i + 1}.** ${p.nickname} — ${p.points} pts (${p.wins}W-${p.losses}L)`)
      .join('\n');

    const embed: DiscordEmbed = {
      title: `🚫 ${eliminatedName} eliminated from ${tournamentName}`,
      description: standingsText || 'No standings available',
      color: 0xe74c3c, // Red
      footer: {
        text: 'Current standings',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish the tournament winner and runner-up when the tournament ends.
   * @returns Whether the completion message was published successfully.
   */
  async postTournamentFinished(
    threadId: string,
    tournamentName: string,
    winner: string,
    runnerUp: string
  ): Promise<boolean> {
    const embed: DiscordEmbed = {
      title: `🎉 ${tournamentName} Finished!`,
      description: `The tournament has come to an end.`,
      color: 0xf1c40f, // Yellow
      fields: [
        {
          name: '🥇 Champion',
          value: winner,
          inline: true,
        },
        {
          name: '🥈 Runner-up',
          value: runnerUp || 'N/A',
          inline: true,
        },
      ],
      footer: {
        text: 'Tournament finished',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }

  /**
   * Publish the cancellation notice for a tournament thread.
   * @returns Whether the cancellation message was published successfully.
   */
  async postTournamentCancelled(
    threadId: string,
    tournamentName: string,
    cancelledBy: string
  ): Promise<boolean> {
    const embed: DiscordEmbed = {
      title: `🛑 Tournament Cancelled`,
      description: `**${tournamentName}** has been cancelled.`,
      color: 0xe74c3c, // Red
      fields: [
        {
          name: 'Cancelled by',
          value: cancelledBy || 'Unknown',
          inline: true,
        },
      ],
      footer: {
        text: 'Tournament cancelled',
      },
      timestamp: new Date().toISOString(),
    };

    return this.publishDiscordMessage(threadId, { embeds: [embed] });
  }
}

export default new DiscordService();
