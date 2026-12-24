/**
 * Worker bootstrap. Starts the outbox relay and schedules daily jobs. Uses
 * pg-boss for cron when available; falls back to an interval scheduler otherwise
 * (both drive the same idempotent job functions).
 */
import PgBoss from 'pg-boss';
import { env } from '../env';
import { logger } from '../lib/logger';
import { startRelay } from './relay';
import { logConsumers } from './consumers';
import { runAllDailyJobs, runAutomations, runOAuthTokenCleanup, runReviewSweep } from './scheduled';
import { pollIntakeMailboxes } from './imap';
import { startEmailDeliveryWorker } from './email-delivery';
import { runSalesWorkDigests } from './sales-digest';
import { runContentDigests } from '../domains/content/digest';
import { runDeliveries } from '../domains/content/deliveries';
import { runPublishReminders } from '../domains/content/publishing';
import { startMessengerWorker } from '../domains/messengers/worker';
import { startAgentRunsWorker } from './agent-runs';
import { localRunBackend } from '../domains/agents/run-service';
import { sweepAgentProposals } from '../domains/agents/proposals';
import { sweepComparisons } from '../domains/scope/comparison';
import { sweepChangeOrders } from '../domains/finance/change-orders';
import { runSuggestions } from '../domains/suggestions/engine';
import { sendHeartbeat } from '../core/telemetry';

let boss: PgBoss | null = null;
let stopEmailDelivery: (() => void) | null = null;
let stopAgentRuns: (() => void) | null = null;
let stopMessengers: (() => Promise<void>) | null = null;

export async function startWorkers(): Promise<void> {
  logConsumers();
  startRelay();
  stopEmailDelivery = startEmailDeliveryWorker();
  stopMessengers = startMessengerWorker();
  if (env.agentWorkerEnabled) stopAgentRuns = startAgentRunsWorker(localRunBackend);

  try {
    boss = new PgBoss({ connectionString: env.databaseUrl, schema: 'pgboss' });
    boss.on('error', (e) => logger.error({ err: e }, 'pg-boss error'));
    await boss.start();
    const queue = 'daily-jobs';
    await boss.createQueue(queue);
    await boss.work(queue, async () => { await runAllDailyJobs(); });
    // Every day at 00:05 UTC
    await boss.schedule(queue, '5 0 * * *');

    const digestQueue = 'sales-work-digests';
    await boss.createQueue(digestQueue);
    await boss.work(digestQueue, async () => { await runSalesWorkDigests(); });
    await boss.schedule(digestQueue, '5 * * * *');
    // Tomorrow's publications (content plan U8): hourly, each person once a day from the workspace's hour.
    const contentDigestQueue = 'content-digests';
    await boss.createQueue(contentDigestQueue);
    await boss.work(contentDigestQueue, async () => { await runContentDigests(); });
    await boss.schedule(contentDigestQueue, '10 * * * *');

    // Approved publications whose time has come (plan 2026-12-24-004, U3): who publishes hears within the minute.
    const publishReminderQueue = 'content-publish-reminders';
    await boss.createQueue(publishReminderQueue);
    await boss.work(publishReminderQueue, async () => { await runPublishReminders(); });
    await boss.schedule(publishReminderQueue, '* * * * *');

    // Approved publications of connected accounts (plan 2026-12-24-004, U5): sent at their time. The queue keeps one
    // run at a time here; between workers the claims do.
    const deliveryQueue = 'content-deliveries';
    await boss.createQueue(deliveryQueue);
    await boss.work(deliveryQueue, async () => { await runDeliveries(); });
    await boss.schedule(deliveryQueue, '* * * * *');

    // IMAP intake polling (PRD §8.6): every 10 minutes
    const imapQueue = 'imap-poll';
    await boss.createQueue(imapQueue);
    await boss.work(imapQueue, async () => { await pollIntakeMailboxes(); });
    await boss.schedule(imapQueue, '*/10 * * * *');
    // Unused OAuth sign-ins: hourly, so "a day" means a day and not two.
    const oauthQueue = 'oauth-token-cleanup';
    await boss.createQueue(oauthQueue);
    await boss.work(oauthQueue, async () => { await runOAuthTokenCleanup(); });
    await boss.schedule(oauthQueue, '35 * * * *');
    // Agents' proposals: expired ones marked so, approved calls whose outcome
    // was lost failed as unknown, old approval tokens deleted.
    const proposalQueue = 'agent-proposal-expiry';
    await boss.createQueue(proposalQueue);
    await boss.work(proposalQueue, async () => { await sweepAgentProposals(); });
    await boss.schedule(proposalQueue, '40 * * * *');
    // Scheduled automations: the due ones start every minute.
    const automationQueue = 'automation-ticker';
    await boss.createQueue(automationQueue);
    await boss.work(automationQueue, async () => { await runAutomations(); });
    await boss.schedule(automationQueue, '* * * * *');
    // Reviews of pull requests a restart or a silent forge left halfway.
    const reviewQueue = 'review-sweep';
    await boss.createQueue(reviewQueue);
    await boss.work(reviewQueue, async () => { await runReviewSweep(); });
    await boss.schedule(reviewQueue, '* * * * *');
    // Comparisons with a project's scope whose end a restart swallowed.
    const scopeQueue = 'scope-check-sweep';
    await boss.createQueue(scopeQueue);
    await boss.work(scopeQueue, async () => { await sweepComparisons(); });
    await boss.schedule(scopeQueue, '* * * * *');
    // Accepted change orders whose project could not take them then.
    const changeQueue = 'change-order-sweep';
    await boss.createQueue(changeQueue);
    await boss.work(changeQueue, async () => { await sweepChangeOrders(); });
    await boss.schedule(changeQueue, '* * * * *');
    // Suggestions (plan 2026-12-24-003): what has not happened, and the places of each person's day.
    const suggestionQueue = 'suggestions';
    await boss.createQueue(suggestionQueue);
    await boss.work(suggestionQueue, async () => { await runSuggestions(); });
    await boss.schedule(suggestionQueue, '2 * * * *');
    // Anonymous usage statistics (docs/telemetry.md), once a day. Every
    // replica may send: the event's uuid is the same for an install and a
    // day, so PostHog keeps one.
    const telemetryQueue = 'usage-heartbeat';
    await boss.createQueue(telemetryQueue);
    await boss.work(telemetryQueue, async () => { await sendHeartbeat(); });
    await boss.schedule(telemetryQueue, '20 3 * * *');
    logger.info('pg-boss scheduled daily jobs + sales and content digests + imap polling + oauth clean-up + proposal expiry + automations + review sweep + suggestions + usage statistics');
  } catch (e) {
    logger.warn({ err: e }, 'pg-boss unavailable; using interval fallback for daily jobs');
    setInterval(() => { runAllDailyJobs().catch((err) => logger.error({ err }, 'daily jobs failed')); }, 6 * 3600_000);
    setInterval(() => { runSalesWorkDigests().catch((err) => logger.error({ err }, 'sales digest failed')); }, 60 * 60_000);
    setInterval(() => { runDeliveries().catch((err) => logger.error({ err }, 'publishing failed')); }, 60_000);
    setInterval(() => { runContentDigests().catch((err) => logger.error({ err }, 'content digest failed')); }, 60 * 60_000);
    setInterval(() => { pollIntakeMailboxes().catch((err) => logger.error({ err }, 'imap poll failed')); }, 10 * 60_000);
    setInterval(() => { runOAuthTokenCleanup().catch((err) => logger.error({ err }, 'oauth clean-up failed')); }, 60 * 60_000);
    setInterval(() => { sweepAgentProposals().catch((err) => logger.error({ err }, 'proposal sweep failed')); }, 60 * 60_000);
    setInterval(() => { runAutomations().catch((err) => logger.error({ err }, 'automation ticker failed')); }, 60_000);
    setInterval(() => { runReviewSweep().catch((err) => logger.error({ err }, 'review sweep failed')); }, 60_000);
    setInterval(() => { sweepComparisons().catch((err) => logger.error({ err }, 'scope comparison sweep failed')); }, 60_000);
    setInterval(() => { sweepChangeOrders().catch((err) => logger.error({ err }, 'change order sweep failed')); }, 60_000);
    setInterval(() => { runSuggestions().catch((err) => logger.error({ err }, 'suggestions failed')); }, 60 * 60_000);
    setInterval(() => { void sendHeartbeat(); }, 24 * 3600_000);
  }

  // run once shortly after boot so a fresh instance catches up
  setTimeout(() => { runAllDailyJobs().catch((err) => logger.error({ err }, 'initial daily jobs failed')); }, 5_000);
  setTimeout(() => { runSalesWorkDigests().catch((err) => logger.error({ err }, 'initial sales digest failed')); }, 7_000);
  setTimeout(() => { runContentDigests().catch((err) => logger.error({ err }, 'initial content digest failed')); }, 8_000);
  setTimeout(() => { runOAuthTokenCleanup().catch((err) => logger.error({ err }, 'initial oauth clean-up failed')); }, 9_000);
  setTimeout(() => { runSuggestions().catch((err) => logger.error({ err }, 'initial suggestions failed')); }, 10_000);
  // A new install shows up the day it starts (once its setup wizard has made the
  // first account); a restart the same day sends the same event again.
  setTimeout(() => { void sendHeartbeat(); }, 60_000);
}

export async function stopWorkers(): Promise<void> {
  stopEmailDelivery?.();
  stopEmailDelivery = null;
  stopAgentRuns?.();
  stopAgentRuns = null;
  await stopMessengers?.();
  stopMessengers = null;
  if (boss) await boss.stop();
}
