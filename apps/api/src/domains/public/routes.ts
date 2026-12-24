import { Hono } from 'hono';
import { getDb, schema, eq, and, or, ne, isNull, isNotNull, asc, desc, inArray, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  publicQuoteCodeSchema, publicQuoteDecisionSchema, careersApplySchema,
  contentClientDecisionSchema,
  parseTaskRefs, computePaidState, type EventType,
  MAX_UPLOAD_BYTES, normalizeIntakeFormConfig, visibleIntakeFields,
  invoicePaymentDetails, type InvoicePaymentFields, type PaymentAccountSettings,
} from '@ordi/shared';
import type { AppEnv } from '../../context';
import { env } from '../../env';
import { err } from '../../lib/errors';
import { contentDisposition } from '../../lib/http';
import { logger } from '../../lib/logger';
import { emit, publishEvent } from '../../core/events';
import { hmacSha256, hmacSha256Matches, encrypt, generateToken } from '../../lib/crypto';
import { fileTokenSecondsLeft } from '../../lib/file-tokens';
import { signFileLinksOut, vetFileLinksIn, vetFilePaths } from '../../core/file-links';
import { assertAttachable } from '../../core/file-access';
import { getObject, isStorageConfigured } from '../../lib/s3';
import {
  submitPublicIntake, assertPublicIntakeRate, intakeBodyLimit, intakeSubmitterKey, type IntakeFile,
} from '../projects/intake';
import { bodyLimit } from 'hono/body-limit';
import { clientIp } from '../../lib/client-ip';
import { INTAKE_EMBED_SCRIPT } from './intake-embed';
import { writeActivity } from '../../core/activity';
import { verifyOAuthState, exchangeGithubCode, exchangeSlackCode } from '../integrations/oauth';
import {
  convertManifestCode, githubAppConfigured, getInstallation, listInstallationRepos,
  upsertInstallationConnection, syncInstallationRepos,
  buildAppManifest, manifestActionUrl, renderManifestLaunchPage,
} from '../integrations/github-app';
import { syncGitLink, type GitCandidate } from '../integrations/git-links';
import { handlePullRequestDelivery } from '../integrations/git-webhook';
import { forgetGithubAppAccess } from '../integrations/github-app-access';
import { bitbucketCandidates } from '../integrations/bitbucket';
import { completeConnectorOAuth } from '../agents/connector-oauth';
import { storeGithubAppConfig, runtimeConfig } from '../../lib/runtime-config';
import { renderInvoicePdf, renderQuotePdf } from '../finance/pdf';
import { fileIntakeItem } from '../scope/requests';
import { quoteScope } from '../scope/scope';
import { applyChangeOrder, changeForClient, holdProjectEnd, releaseRequest } from '../finance/change-orders';
import { taxRateLabel, invoiceCredited } from '../finance/service';
import { clientReview, decideByLink } from '../content/review-links';
import { acceptance, lockForAnswer, questionsTo, sendDecisionCode, takeDecisionCode } from '../finance/decision-codes';
import { emailConfigured } from '../../lib/email';

/**
 * The invoices and quotes a client may open by link. A draft has a token from
 * its first minute but is not theirs to see yet: to the client it does not
 * exist, and neither does an invoice canceled before it was ever sent.
 */
const invoiceForClient = and(
  isNull(schema.invoices.deletedAt),
  ne(schema.invoices.status, 'draft'),
  or(ne(schema.invoices.status, 'canceled'), isNotNull(schema.invoices.sentAt)),
)!;
const quoteForClient = and(isNull(schema.quotes.deletedAt), ne(schema.quotes.status, 'draft'))!;

/**
 * What a public invoice/quote page (and its PDF) may know about the parties:
 * the issuer's name, logo, requisites and invoice branding, and the client's
 * name plus its own billing requisites. Nothing else on either row leaves.
 */
async function documentParties(companyId: string) {
  const { db } = getDb();
  const [company] = await db.select({
    name: schema.companies.name, billingEmail: schema.companies.billingEmail, address: schema.companies.address,
  }).from(schema.companies).where(eq(schema.companies.id, companyId));
  const [ws] = await db.select({
    name: schema.workspaceSettings.name,
    logo: schema.workspaceSettings.logo,
    legalDetails: schema.workspaceSettings.legalDetails,
    invoiceSettings: schema.workspaceSettings.invoiceSettings,
  }).from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
  const billing = (company?.address ?? {}) as { legalName?: string | null; taxId?: string | null; address?: string | null };
  return {
    companyRow: { name: company?.name ?? '', billingEmail: company?.billingEmail ?? null, address: company?.address ?? null },
    workspaceRow: ws ?? null,
    company: {
      name: company?.name ?? null,
      legalName: billing.legalName ?? null, taxId: billing.taxId ?? null, address: billing.address ?? null,
      logo: null as string | null,
    },
    workspace: { name: ws?.name ?? 'ordi', logo: ws?.logo ?? null, legalDetails: ws?.legalDetails ?? {} },
    invoiceSettings: ws?.invoiceSettings ?? {},
  };
}

/**
 * The branding a public page gets: never the whole settings object, which
 * holds every payment account. An invoice page also gets the one set of
 * payment details printed on that invoice.
 */
function publicBranding(settings: unknown, invoice?: InvoicePaymentFields) {
  const s = (settings && typeof settings === 'object' ? settings : {}) as {
    accentColor?: string | null; footerNote?: string | null; showLogo?: boolean;
  } & PaymentAccountSettings;
  return {
    accentColor: s.accentColor ?? null,
    footerNote: s.footerNote ?? null,
    showLogo: s.showLogo,
    ...(invoice ? { paymentDetails: invoicePaymentDetails(invoice, s) } : {}),
  };
}

/**
 * Public (unauthenticated) surface (PRD §11.2/11.3/11.8, §8.6, §12.3, §13.1).
 * Mounted at app root `/` (the git webhook uses the full `/api/v1/...` path).
 * Unknown or expired tokens return 404 – existence is never leaked.
 */

// ── Simple in-memory rate limiter (per IP) for the careers form (PRD §12.3). The intake ──
// form counts its stored requests instead (projects/intake.ts), which survives restarts.
const rateBuckets = new Map<string, number[]>();
function rateLimitOk(key: string, limit = 5, windowMs = 60_000): boolean {
  const now = Date.now();
  const hits = (rateBuckets.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    rateBuckets.set(key, hits);
    return false;
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  return true;
}

export function publicRoutes() {
  const app = new Hono<AppEnv>();

  // ── Public invoice page (PRD §11.3) ──
  /**
   * A file reached by its signed link (lib/file-tokens): the bytes stream
   * through the API, so storage itself is never exposed to a browser – the
   * old 302 to a presigned url sent the client to an endpoint that, on a
   * self-hosted MinIO, exists only inside the docker network.
   *
   * A wrong token is a 404, not a 403: the same rule as every other public
   * token here – existence is never leaked. So is an expired one, and one
   * from before links expired.
   */
  app.get('/files/:id/:token', async (c) => {
    const id = c.req.param('id');
    const token = c.req.param('token');
    if (fileTokenSecondsLeft(id, token) <= 0) throw err.notFound();
    const { db } = getDb();
    const [att] = await db.select().from(schema.attachments).where(eq(schema.attachments.id, id));
    if (!att) throw err.notFound();
    const object = await getObject(att.fileKey);
    if (!object) throw err.domain('Object storage is not configured');
    const mime = att.mime || object.contentType || 'application/octet-stream';
    c.header('Content-Type', mime);
    // Files now come from the app's own origin, so an uploaded HTML or SVG
    // opened as a page would run its scripts here. `sandbox` gives such a
    // document a unique origin and no scripts; embedding as <img> is
    // unaffected (image contexts never ran scripts to begin with).
    if (/html|svg|xml/i.test(mime)) c.header('Content-Security-Policy', 'sandbox');
    const length = object.contentLength ?? att.size;
    if (length) c.header('Content-Length', String(length));
    c.header('Content-Disposition', contentDisposition('inline', att.filename));
    // An attachment id always names the same bytes, so the link caches for
    // as long as it lives – and not past that, or a lapsed link would keep
    // showing the file from the cache. Measured after the storage fetch, so a
    // slow one does not stretch it.
    c.header('Cache-Control', `private, max-age=${fileTokenSecondsLeft(id, token)}, immutable`);
    return c.body(object.body);
  });

  /**
   * Workspace logo for mail clients. The logo lives in settings as a data:
   * URI, which Gmail and friends refuse to render inside an email – so emails
   * link here and the same bytes stream from the app's own origin. The logo
   * already shows on public invoice/quote pages, so this leaks nothing new.
   */
  app.get('/branding/logo', async (c) => {
    const { db } = getDb();
    const [ws] = await db.select({ logo: schema.workspaceSettings.logo })
      .from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
    const m = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(ws?.logo ?? '');
    if (!m) throw err.notFound();
    c.header('Content-Type', m[1]!);
    // Not immutable – a replaced logo should show up in new opens within the hour.
    c.header('Cache-Control', 'public, max-age=3600');
    return c.body(Uint8Array.from(Buffer.from(m[2]!, 'base64')));
  });

  app.get('/i/:token', async (c) => {
    const { db } = getDb();
    const token = c.req.param('token');
    const [inv] = await db.select().from(schema.invoices)
      .where(and(eq(schema.invoices.publicToken, token), invoiceForClient));
    if (!inv) throw err.notFound();

    let status = inv.status;
    let viewedAt = inv.viewedAt;
    if (!inv.viewedAt) {
      viewedAt = new Date();
      // Decided on the row as it is now, not as it was read: a payment or a
      // cancellation committed in between must not be written back to "viewed".
      const [seen] = await db.update(schema.invoices)
        .set({ viewedAt, status: sql`case when ${schema.invoices.status} = 'sent' then 'viewed' else ${schema.invoices.status} end` })
        .where(and(eq(schema.invoices.id, inv.id), isNull(schema.invoices.viewedAt)))
        .returning({ status: schema.invoices.status });
      if (seen) {
        status = seen.status;
        await emit({
          type: 'invoice.viewed', aggregateType: 'invoice', aggregateId: inv.id,
          payload: { ref: inv.number }, actorId: null, actorType: 'system',
        });
      }
    }

    const items = await db.select({
      description: schema.invoiceItems.description,
      quantity: schema.invoiceItems.quantity,
      unitPrice: schema.invoiceItems.unitPrice,
      amount: schema.invoiceItems.amount,
      position: schema.invoiceItems.position,
      taxRateId: schema.invoiceItems.taxRateId,
    }).from(schema.invoiceItems)
      .where(eq(schema.invoiceItems.invoiceId, inv.id))
      .orderBy(asc(schema.invoiceItems.position));

    const parties = await documentParties(inv.companyId);

    // Credit notes settle the balance too; amount_paid is cash only.
    const amountCredited = await invoiceCredited(inv.id);
    const { outstanding } = computePaidState({
      total: Number(inv.total), payments: [Number(inv.amountPaid)], creditNotes: [amountCredited],
    });
    return c.json({
      invoice: {
        number: inv.number, status, currency: inv.currency,
        issueDate: inv.issueDate, dueDate: inv.dueDate, language: inv.language,
        discountType: inv.discountType, discountValue: inv.discountValue,
        subtotal: inv.subtotal, taxTotal: inv.taxTotal, total: inv.total,
        taxRateLabel: await taxRateLabel(items),
        paymentCurrency: inv.paymentCurrency, exchangeRate: inv.exchangeRate,
        notes: inv.notes, terms: inv.terms, viewedAt,
      },
      items: items.map(({ taxRateId: _taxRateId, ...it }) => it),
      company: parties.company,
      workspace: parties.workspace,
      invoiceSettings: publicBranding(parties.invoiceSettings, inv),
      amountPaid: Number(inv.amountPaid),
      amountCredited,
      outstanding,
    });
  });

  // ── Invoice PDF: the same document the email carries, reachable from the public page ──
  app.get('/i/:token/pdf', async (c) => {
    const { db } = getDb();
    const [inv] = await db.select().from(schema.invoices)
      .where(and(eq(schema.invoices.publicToken, c.req.param('token')), invoiceForClient));
    if (!inv) throw err.notFound();
    const items = await db.select().from(schema.invoiceItems)
      .where(eq(schema.invoiceItems.invoiceId, inv.id)).orderBy(asc(schema.invoiceItems.position));
    const parties = await documentParties(inv.companyId);
    const pdf = await renderInvoicePdf({ ...inv, amountCredited: await invoiceCredited(inv.id), taxRateName: await taxRateLabel(items) }, items, parties.companyRow, parties.workspaceRow);
    c.header('Content-Type', 'application/pdf');
    c.header('Content-Disposition', contentDisposition('inline', `${inv.number}.pdf`));
    c.header('Cache-Control', 'private, no-store');
    return c.body(new Uint8Array(pdf));
  });

  // ── Public quote page (PRD §11.2) ──
  app.get('/q/:token', async (c) => {
    const { db } = getDb();
    const token = c.req.param('token');
    const open = and(eq(schema.quotes.publicToken, token), quoteForClient);
    // Text and version come from one row: an edit in between must not pair the
    // old terms with the new version, which an answer would then accept.
    const q = await db.transaction(async (tx) => {
      // Only while it is still "sent": a decision made a moment ago stands.
      const [seen] = await tx.update(schema.quotes).set({ status: 'viewed' })
        .where(and(open, eq(schema.quotes.status, 'sent'))).returning();
      if (!seen) return (await tx.select().from(schema.quotes).where(open))[0];
      // The row keeps no date of its own; the quote page reads it from here.
      await writeActivity(tx, { entityType: 'quote', entityId: seen.id, action: 'viewed', before: { status: 'sent' }, after: { status: 'viewed' }, actorId: null, actorType: 'system' });
      return seen;
    });
    if (!q) throw err.notFound();

    // Read after it: the lines and the scope are fixed once the quote is out.
    const scope = await quoteScope(q.id);
    const items = await db.select({
      description: schema.quoteItems.description,
      quantity: schema.quoteItems.quantity,
      unitPrice: schema.quoteItems.unitPrice,
      amount: schema.quoteItems.amount,
      position: schema.quoteItems.position,
      taxRateId: schema.quoteItems.taxRateId,
    }).from(schema.quoteItems)
      .where(eq(schema.quoteItems.quoteId, q.id))
      .orderBy(asc(schema.quoteItems.position));

    const parties = await documentParties(q.companyId);

    return c.json({
      quote: {
        number: q.number, status: q.status, version: q.version, currency: q.currency,
        issueDate: q.issueDate, validUntil: q.validUntil, language: q.language,
        discountType: q.discountType, discountValue: q.discountValue,
        subtotal: q.subtotal, taxTotal: q.taxTotal, total: q.total,
        taxRateLabel: await taxRateLabel(items),
        notes: q.notes, terms: q.terms, acceptedAt: q.acceptedAt,
        scope: scope && { lines: scope.lines.map(({ kind, text }) => ({ kind, text })), revisions: scope.revisions },
      },
      // A change order: the project it changes, and what its author leaves in for the client.
      change: await changeForClient(q),
      // Whether accepting takes an emailed code, and the masked addresses it can go to.
      acceptance: ['sent', 'viewed'].includes(q.status) ? await acceptance(q) : null,
      // An address the client already has, for a question the page does not answer.
      questionsTo: ['accepted', 'declined'].includes(q.status) ? null : await questionsTo(q.id, (parties.workspace.legalDetails as { email?: string | null }).email),
      items: items.map(({ taxRateId: _taxRateId, ...it }) => it),
      company: parties.company,
      workspace: parties.workspace,
      invoiceSettings: publicBranding(parties.invoiceSettings),
    });
  });

  // ── Quote PDF (public, by token) ──
  app.get('/q/:token/pdf', async (c) => {
    const { db } = getDb();
    const [q] = await db.select().from(schema.quotes)
      .where(and(eq(schema.quotes.publicToken, c.req.param('token')), quoteForClient));
    if (!q) throw err.notFound();
    const items = await db.select().from(schema.quoteItems)
      .where(eq(schema.quoteItems.quoteId, q.id)).orderBy(asc(schema.quoteItems.position));
    const parties = await documentParties(q.companyId);
    // Without the billing email: the page masks it, and a forwarded link must not tell it here either.
    const pdf = await renderQuotePdf({ ...q, taxRateName: await taxRateLabel(items), scope: await quoteScope(q.id), change: await changeForClient(q) }, items, { ...parties.companyRow, billingEmail: null }, parties.workspaceRow);
    c.header('Content-Type', 'application/pdf');
    c.header('Content-Disposition', contentDisposition('inline', `${q.number}.pdf`));
    c.header('Cache-Control', 'private, no-store');
    return c.body(new Uint8Array(pdf));
  });

  // ── The code an acceptance is confirmed with (PRD §11.2) ──
  app.post('/q/:token/code', async (c) => {
    const { db } = getDb();
    const body = publicQuoteCodeSchema.parse(await c.req.json());
    const [q] = await db.select({ id: schema.quotes.id }).from(schema.quotes)
      .where(and(eq(schema.quotes.publicToken, c.req.param('token')), quoteForClient));
    if (!q) throw err.notFound();
    await sendDecisionCode(q.id, { ...body, ip: clientIp(c) });
    return c.json({ ok: true });
  });

  // ── Quote accept/decline (PRD §11.2) ──
  app.post('/q/:token/decision', vetFileLinksIn, async (c) => {
    const { db } = getDb();
    const token = c.req.param('token');
    const body = publicQuoteDecisionSchema.parse(await c.req.json());
    const [found] = await db.select({ id: schema.quotes.id }).from(schema.quotes)
      .where(and(eq(schema.quotes.publicToken, token), quoteForClient));
    if (!found) throw err.notFound();
    const accepted = body.decision === 'accept';
    const needsCode = accepted && await emailConfigured('invoices');
    const refused = await db.transaction(async (tx) => {
      // The first answer counts: of two sent at once, the second finds the quote decided.
      const q = await lockForAnswer(tx, found.id, body.version);
      // Another change order may have moved the project's end since they opened the page: they accept the day they read.
      if (accepted) await holdProjectEnd(tx, q);
      if (accepted && body.endDate !== undefined && body.endDate !== ((await changeForClient(q, tx))?.endDate ?? null)) {
        throw err.conflict('The end of the project has moved since this page was opened. Read it again before answering', { code: 'quote_changed' });
      }
      const confirmed = needsCode ? await takeDecisionCode(tx, q, body.code) : null;
      if (confirmed && 'refused' in confirmed) return confirmed;
      const answer = accepted
        ? { status: 'accepted', acceptedAt: new Date(), acceptedVersion: q.version, acceptedEmail: confirmed?.email ?? null }
        : { status: 'declined', declineComment: body.comment };
      await tx.update(schema.quotes).set(answer).where(eq(schema.quotes.id, q.id));
      await writeActivity(tx, {
        entityType: 'quote', entityId: q.id, action: answer.status, before: { status: q.status },
        after: { status: answer.status, ...(accepted ? { acceptedVersion: q.version, acceptedEmail: confirmed?.email ?? null } : {}) },
        actorId: null, actorType: 'system',
      });
      await publishEvent(tx, {
        type: accepted ? 'quote.accepted' : 'quote.declined', aggregateType: 'quote', aggregateId: q.id,
        payload: { ownerId: null, ref: q.number }, actorId: null, actorType: 'system',
      });
      if (accepted) await applyChangeOrder(tx, q.id, null);
      else await releaseRequest(tx, q);
      return null;
    });
    if (refused) throw err.domain('The code was not accepted', { code: refused.refused, triesLeft: refused.triesLeft });
    return c.json({ ok: true });
  });

  // ── A client's review of publications, without an account (PRD §12a.12) ──
  app.get('/r/:token', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(await clientReview(c.req.param('token')));
  });
  app.post('/r/:token/items/:id/decision', vetFileLinksIn, async (c) => {
    if (!rateLimitOk(`review:${clientIp(c)}`, 60)) throw err.rateLimited('Too many decisions at once: try again in a minute');
    return c.json(await decideByLink(c.req.param('token'), c.req.param('id'), contentClientDecisionSchema.parse(await c.req.json())));
  });

  // ── Light client portal (PRD §11.8) ──
  app.get('/portal/:token', async (c) => {
    const { db } = getDb();
    const token = c.req.param('token');
    const [company] = await db.select().from(schema.companies)
      .where(and(eq(schema.companies.portalToken, token), isNull(schema.companies.deletedAt)));
    if (!company || !company.portalEnabled) throw err.notFound();

    const invoices = await db.select().from(schema.invoices)
      .where(and(eq(schema.invoices.companyId, company.id), invoiceForClient))
      .orderBy(desc(schema.invoices.issueDate));
    const quotes = await db.select().from(schema.quotes)
      .where(and(eq(schema.quotes.companyId, company.id), quoteForClient))
      .orderBy(desc(schema.quotes.issueDate));

    return c.json({
      company: { name: company.name },
      invoices: invoices.map((i) => ({
        number: i.number, status: i.status, total: Number(i.total),
        amountPaid: Number(i.amountPaid), currency: i.currency,
        issueDate: i.issueDate, dueDate: i.dueDate, link: `/i/${i.publicToken}`,
      })),
      quotes: quotes.map((q) => ({
        number: q.number, status: q.status, total: Number(q.total),
        currency: q.currency, issueDate: q.issueDate, validUntil: q.validUntil,
        link: `/q/${q.publicToken}`,
      })),
    });
  });

  // ── Intake form (PRD §8.6) ──
  /**
   * What the public page renders: the visible fields in order, the texts and
   * accent the project configured, and the workspace's name and logo. Hidden
   * fields never leave the server.
   */
  app.get('/intake/:token', async (c) => {
    const { db } = getDb();
    const [settings] = await db.select().from(schema.intakeSettings)
      .where(eq(schema.intakeSettings.formToken, c.req.param('token')));
    if (!settings || !settings.formEnabled) throw err.notFound();
    const [project] = await db.select({ name: schema.projects.name }).from(schema.projects)
      .where(and(eq(schema.projects.id, settings.projectId), isNull(schema.projects.deletedAt)));
    if (!project) throw err.notFound();
    const [ws] = await db.select({ name: schema.workspaceSettings.name, logo: schema.workspaceSettings.logo })
      .from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
    const config = normalizeIntakeFormConfig(settings.formConfig);
    return c.json({
      projectName: project.name,
      workspaceName: ws?.name ?? null,
      // Served by /branding/logo: a data: URI in settings, streamed as bytes.
      logoUrl: ws?.logo?.startsWith('data:') ? '/api/v1/branding/logo' : null,
      form: {
        heading: config.heading,
        intro: config.intro,
        submitLabel: config.submitLabel,
        successMessage: config.successMessage,
        accentColor: config.accentColor,
        fields: visibleIntakeFields(config).map(({ hidden: _hidden, ...field }) => field),
        attachments: config.allowAttachments && isStorageConfigured()
          ? { maxFiles: config.maxAttachments, maxBytes: MAX_UPLOAD_BYTES }
          : null,
      },
    });
  });

  /**
   * A submission: JSON (`{ values, honeypot }`), or multipart with the same
   * JSON in a `payload` part and the files in `files` parts.
   */
  app.post('/intake/:token', async (c) => {
    const { db } = getDb();
    const [settings] = await db.select().from(schema.intakeSettings)
      .where(eq(schema.intakeSettings.formToken, c.req.param('token')));
    if (!settings || !settings.formEnabled) throw err.notFound();
    // Same answer as the GET: the form of a deleted project is gone, not
    // quietly collecting requests nobody can see.
    const [live] = await db.select({ id: schema.projects.id }).from(schema.projects)
      .where(and(eq(schema.projects.id, settings.projectId), isNull(schema.projects.deletedAt)));
    if (!live) throw err.notFound();

    // Refused before the body is read: a flood never gets its files buffered.
    const submitterKey = intakeSubmitterKey(clientIp(c));
    await assertPublicIntakeRate(submitterKey);

    const config = normalizeIntakeFormConfig(settings.formConfig);
    const takesFiles = config.allowAttachments && isStorageConfigured();
    let body: unknown;
    const files: IntakeFile[] = [];
    const limit = bodyLimit({
      maxSize: intakeBodyLimit(settings.formConfig),
      onError: () => { throw err.validation('Request too large', { files: 'too_large' }); },
    });
    await limit(c, async () => {
      if ((c.req.header('content-type') ?? '').includes('multipart/form-data')) {
        const form = await c.req.parseBody({ all: true });
        try {
          body = typeof form['payload'] === 'string' ? JSON.parse(form['payload']) : {};
        } catch {
          throw err.validation('payload must be JSON');
        }
        const parts = [form['files']].flat().filter((part): part is File => part instanceof File);
        // Counted and sized from the part headers, before any bytes are copied.
        if (parts.length && !takesFiles) throw err.validation('This form does not take files', { files: 'not_allowed' });
        if (parts.length > config.maxAttachments) throw err.validation('Too many files', { files: 'too_many' });
        if (parts.some((part) => part.size > MAX_UPLOAD_BYTES)) throw err.validation('File too large', { files: 'too_large' });
        for (const part of parts) {
          files.push({ filename: await vetFilePaths(part.name, undefined), mime: part.type, content: new Uint8Array(await part.arrayBuffer()) });
        }
      } else {
        body = await c.req.json().catch(() => {
          throw err.validation('Body must be JSON');
        });
      }
    });

    // File paths are vetted here, after the size cap, and in the payload as it
    // was parsed – a multipart part's JSON escapes never show in its bytes. A
    // visitor has no rights of their own: only a recent link is kept
    // (core/file-links).
    if (body !== undefined) {
      const text = JSON.stringify(body);
      if (text.includes('/api/v1/files/')) body = JSON.parse(await vetFilePaths(text, undefined));
    }
    await submitPublicIntake({ projectId: settings.projectId, formConfig: settings.formConfig, body, files, submitterKey });
    return c.json({ ok: true });
  });

  /**
   * The embed loader: pasted on any site next to a `data-ordi-intake`
   * element, it puts the form there in an iframe that grows with its content.
   */
  app.get('/embed/intake.js', (c) => {
    c.header('Content-Type', 'application/javascript; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=3600');
    return c.body(INTAKE_EMBED_SCRIPT);
  });

  // ── Careers public page + application (PRD §12.3) ──
  // The job description is a document: images in it are signed for the visitor.
  app.get('/careers/:token', signFileLinksOut, async (c) => {
    const { db } = getDb();
    const [job] = await db.select().from(schema.jobOpenings)
      .where(and(eq(schema.jobOpenings.publicToken, c.req.param('token')), isNull(schema.jobOpenings.deletedAt)));
    if (!job || !job.publicEnabled) throw err.notFound();
    return c.json({ title: job.title, description: job.description });
  });

  app.post('/careers/:token', vetFileLinksIn, async (c) => {
    const { db } = getDb();
    const [job] = await db.select().from(schema.jobOpenings)
      .where(and(eq(schema.jobOpenings.publicToken, c.req.param('token')), isNull(schema.jobOpenings.deletedAt)));
    if (!job || !job.publicEnabled) throw err.notFound();

    const body = careersApplySchema.parse(await c.req.json());
    if (body.honeypot && body.honeypot.trim() !== '') return c.json({ ok: true });
    // A visitor has no uploads of their own, so any attachment id named here
    // is someone else's file – which recruiters would then open as a CV.
    await assertAttachable(null, body.resumeAttachmentId);
    if (!rateLimitOk(`careers:${clientIp(c)}`)) throw err.rateLimited();

    const [stage] = await db.select({ id: schema.applicantStages.id })
      .from(schema.applicantStages).orderBy(asc(schema.applicantStages.position)).limit(1);
    if (!stage) throw err.domain('Applications are not open');

    await db.insert(schema.applicants).values({
      id: ulid(),
      jobOpeningId: job.id,
      name: body.name,
      email: body.email,
      coverText: body.coverText,
      resumeAttachmentId: body.resumeAttachmentId ?? null,
      stageId: stage.id,
      source: 'careers',
      createdFrom: 'form',
    });
    return c.json({ ok: true });
  });

  // ── GitHub OAuth callback (PRD §13.1) – public; GitHub redirects the browser here. ──
  app.get('/integrations/git/oauth/callback', async (c) => {
    const appUrl = env.appUrl.replace(/\/$/, '');
    try {
      const code = c.req.query('code');
      const state = verifyOAuthState(c.req.query('state'));
      if (!code || !state) return c.redirect(`${appUrl}/settings/integrations?git=error`);
      const { token } = await exchangeGithubCode(code);
      const { db } = getDb();
      const id = ulid();
      await db.insert(schema.gitConnections).values({
        id,
        provider: 'github',
        credentials: encrypt(JSON.stringify({ token, tokenType: 'oauth' })),
        webhookSecret: generateToken(),
        status: 'connected',
        createdBy: state.userId,
      });
      await writeActivity(db, {
        entityType: 'git_connection', entityId: id, action: 'created',
        after: { provider: 'github' }, actorId: state.userId, actorType: 'user',
      });
      return c.redirect(`${appUrl}/settings/integrations?git=connected`);
    } catch {
      return c.redirect(`${appUrl}/settings/integrations?git=error`);
    }
  });

  // ── MCP connector OAuth callback – public; the provider redirects the
  // browser here after consent. No session: the redirect carries no bearer
  // header and the desktop app has no cookie, so the consent may well finish
  // in the system browser. The single-use state stored at the guarded start
  // authenticates it and names the admin (completeConnectorOAuth). ──
  app.get('/mcp-connectors/oauth/callback', async (c) => {
    const q = c.req.query();
    const back = `${env.appUrl.replace(/\/$/, '')}/settings/connectors`;
    if (q.error || !q.code || !q.state) {
      return c.redirect(`${back}?oauth=error&reason=${encodeURIComponent(q.error_description ?? q.error ?? 'missing code')}`);
    }
    try {
      const done = await completeConnectorOAuth(q.code, q.state);
      return c.redirect(`${back}?oauth=connected&connector=${encodeURIComponent(done.slug)}`);
    } catch (e) {
      return c.redirect(`${back}?oauth=error&reason=${encodeURIComponent((e as Error).message)}`);
    }
  });

  // ── GitHub App manifest launch – public; the desktop app opens it in the
  // system browser (see manifestLaunchUrl). The signed state, issued by the
  // guarded POST /integrations/github-app/manifest, stands in for the session
  // the browser does not have; the page itself changes nothing, it only posts
  // the manifest to GitHub. ──
  app.get('/integrations/github-app/manifest/launch', async (c) => {
    const appUrl = env.appUrl.replace(/\/$/, '');
    const state = c.req.query('state');
    if (!verifyOAuthState(state)) return c.redirect(`${appUrl}/settings/integrations?githubApp=error`);
    const organization = c.req.query('organization')?.trim() || undefined;
    const { db } = getDb();
    const [ws] = await db.select({ name: schema.workspaceSettings.name })
      .from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
    return c.html(renderManifestLaunchPage(
      manifestActionUrl(state!, organization),
      JSON.stringify(buildAppManifest(ws?.name || 'ordi')),
    ));
  });

  // ── GitHub App setup callback (PRD §13.1) – public; GitHub redirects here
  // twice: once after creating the app from our manifest (?code=..., state
  // verified), and once after each installation (?installation_id=...,
  // authenticated by looking the id up under the app's own JWT – only real
  // installations of OUR app resolve). ──
  app.get('/integrations/github-app/setup', async (c) => {
    const appUrl = env.appUrl.replace(/\/$/, '');
    const { db } = getDb();

    // Manifest conversion: the one-time code becomes the app's credentials.
    const code = c.req.query('code');
    if (code) {
      try {
        const state = verifyOAuthState(c.req.query('state'));
        if (!state) return c.redirect(`${appUrl}/settings/integrations?githubApp=error`);
        const converted = await convertManifestCode(code);
        await storeGithubAppConfig(converted);
        await writeActivity(db, {
          entityType: 'workspace', entityId: 'workspace', action: 'github_app_created',
          after: { slug: converted.slug, appId: converted.appId },
          actorId: state.userId, actorType: 'user',
        });
        return c.redirect(`${appUrl}/settings/integrations?githubApp=created`);
      } catch {
        return c.redirect(`${appUrl}/settings/integrations?githubApp=error`);
      }
    }

    // Installation redirect: create/revive the connection and sync its repos.
    const installationId = c.req.query('installation_id');
    if (installationId) {
      try {
        const appCfg = await githubAppConfigured();
        if (!appCfg) return c.redirect(`${appUrl}/settings/integrations?githubApp=error`);
        const installation = await getInstallation(appCfg, installationId);
        if (!installation) return c.redirect(`${appUrl}/settings/integrations?githubApp=error`);
        const connectionId = await upsertInstallationConnection({
          installationId: installation.id, accountLogin: installation.accountLogin,
        });
        const repos = await listInstallationRepos(appCfg, installation.id);
        await syncInstallationRepos(connectionId, repos);
        await writeActivity(db, {
          entityType: 'git_connection', entityId: connectionId, action: 'created',
          after: { provider: 'github', kind: 'app', accountLogin: installation.accountLogin, repos: repos.length },
          actorId: null, actorType: 'integration',
        });
        return c.redirect(`${appUrl}/settings/integrations?githubApp=installed`);
      } catch {
        return c.redirect(`${appUrl}/settings/integrations?githubApp=error`);
      }
    }

    return c.redirect(`${appUrl}/settings/integrations`);
  });

  // ── Slack OAuth callback – public; Slack redirects the browser here. ──
  app.get('/integrations/slack/oauth/callback', async (c) => {
    const appUrl = env.appUrl.replace(/\/$/, '');
    try {
      const code = c.req.query('code');
      const state = verifyOAuthState(c.req.query('state'));
      if (!code || !state) return c.redirect(`${appUrl}/settings/integrations?slack=error`);
      const conn = await exchangeSlackCode(code);
      const { db } = getDb();
      // Single-row semantics: replace any existing connection on reconnect.
      await db.delete(schema.slackConnections);
      const id = ulid();
      await db.insert(schema.slackConnections).values({
        id,
        teamId: conn.teamId,
        teamName: conn.teamName,
        botToken: encrypt(conn.botToken),
        scope: conn.scope,
        createdBy: state.userId,
      });
      await writeActivity(db, {
        entityType: 'slack_connection', entityId: id, action: 'created',
        after: { teamId: conn.teamId, teamName: conn.teamName }, actorId: state.userId, actorType: 'user',
      });
      return c.redirect(`${appUrl}/settings/integrations?slack=connected`);
    } catch {
      return c.redirect(`${appUrl}/settings/integrations?slack=error`);
    }
  });

  // ── Inbound Slack (events + slash commands) – signed with the app's signing secret. ──

  /** Slack v0 request signature: v0=HMAC(secret, "v0:<ts>:<raw>"), ±5 min replay window. */
  async function slackSignatureOk(ts: string | undefined, signature: string | undefined, raw: string): Promise<boolean> {
    const secret = (await runtimeConfig()).slack?.signingSecret;
    if (!secret || !ts || !signature) return false;
    if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
    return signature === `v0=${hmacSha256(secret, `v0:${ts}:${raw}`)}`;
  }

  // Events API: today only the URL-verification handshake and an ack – the
  // subscription exists so the Slack app can be wired up once and richer
  // event handling can land without another app-config round.
  app.post('/api/v1/integrations/slack/events', async (c) => {
    const raw = await c.req.text();
    if (!(await slackSignatureOk(c.req.header('x-slack-request-timestamp'), c.req.header('x-slack-signature'), raw))) {
      return c.json({ error: 'bad signature' }, 401);
    }
    let payload: any;
    try { payload = JSON.parse(raw); } catch { return c.json({ ok: true }); }
    if (payload?.type === 'url_verification') return c.json({ challenge: payload.challenge });
    return c.json({ ok: true });
  });

  // Slash command (`/ordi <request text>`): files an intake item on the project
  // whose Slack channel this is – the same triage queue the public form and the
  // mailbox feed, so no actor/permission question arises for the Slack user.
  app.post('/api/v1/integrations/slack/commands', async (c) => {
    const raw = await c.req.text();
    if (!(await slackSignatureOk(c.req.header('x-slack-request-timestamp'), c.req.header('x-slack-signature'), raw))) {
      return c.json({ error: 'bad signature' }, 401);
    }
    const form = new URLSearchParams(raw);
    const channelId = form.get('channel_id') ?? '';
    const text = (form.get('text') ?? '').trim();
    const userName = form.get('user_name') ?? '';
    const ephemeral = (t: string) => c.json({ response_type: 'ephemeral', text: t });

    const { db } = getDb();
    const [project] = await db.select({ id: schema.projects.id, name: schema.projects.name })
      .from(schema.projects)
      .where(and(isNull(schema.projects.deletedAt), sql`${schema.projects.settings}->>'slackChannelId' = ${channelId}`));
    if (!project) {
      return ephemeral('This channel is not linked to an ordi project. Link one in the project settings → Integrations.');
    }
    if (!text) return ephemeral('Usage: /ordi <request text> – files a request into the project intake queue.');

    await fileIntakeItem({
      id: ulid(),
      projectId: project.id,
      source: 'slack',
      requesterName: userName ? `${userName} (Slack)` : 'Slack',
      title: text.slice(0, 500),
      description: text.length > 500 ? text.slice(0, 20_000) : '',
    });
    return ephemeral(`Request filed to *${project.name}* – the team will triage it in the project's Requests tab.`);
  });

  // ── Incoming git webhook (PRD §13.1) – always 200 to avoid provider retries. ──
  // The answer never says why nothing happened (a forge retries on anything
  // else), so the log does: every delivery that changes nothing is logged with
  // its reason, and a processed one with what it linked. That is what to read
  // when a branch or a pull request does not show on its task.
  app.post('/api/v1/integrations/git/:provider/webhook', async (c) => {
    const provider = c.req.param('provider');
    const deliveryId = c.req.header('x-github-delivery')
      ?? c.req.header('x-gitlab-event-uuid')
      ?? c.req.header('x-gitea-delivery')
      ?? c.req.header('x-request-uuid') // bitbucket
      ?? null;
    const event = c.req.header('x-github-event') ?? c.req.header('x-gitlab-event') ?? c.req.header('x-gitea-event')
      ?? c.req.header('x-event-key') // bitbucket
      ?? null;
    const delivery = { provider, deliveryId, event };
    const ignored = (reason: string, extra: Record<string, unknown> = {}) => {
      logger.info({ ...delivery, ...extra }, `git webhook ignored: ${reason}`);
      return c.json({ ok: true });
    };
    /** The delivery's key in git_webhook_deliveries once it is ours to process, to forget if we fail. */
    let claimed: string | null = null;
    try {
      const raw = await c.req.text();
      const { db } = getDb();

      // Signature verification: find the connection whose secret matches.
      const sigHeader = c.req.header('x-hub-signature-256')
        ?? c.req.header('x-gitea-signature')
        ?? c.req.header('x-gitlab-token')
        ?? c.req.header('x-hub-signature') // bitbucket (sha256=…)
        ?? '';
      const sig = sigHeader.replace(/^sha256=/, '');
      const connections = await db.select().from(schema.gitConnections)
        .where(eq(schema.gitConnections.provider, provider));
      let matched: (typeof connections)[number] | undefined;
      for (const conn of connections) {
        if (sig && hmacSha256Matches(conn.webhookSecret, raw, sig)) { matched = conn; break; }
      }

      // GitHub App deliveries sign with the app-level secret; the connection
      // is identified by the installation id inside the payload instead.
      let viaApp = false;
      if (!matched && provider === 'github' && sig) {
        const appCfg = await githubAppConfigured();
        if (appCfg && hmacSha256Matches(appCfg.webhookSecret, raw, sig)) viaApp = true;
      }

      // Only a signed delivery may write a pull request or its events (R6):
      // they start runs. The fallback below links tasks and does nothing more.
      const verified = !!matched || viaApp;

      // No signature header: fall back to a single configured connection (best-effort).
      if (!matched && !viaApp && !sig && connections.length === 1) matched = connections[0];
      if (!matched && !viaApp) {
        return ignored(sig ? 'the signature matches no connection and not the GitHub App secret' : 'no signature and not exactly one connection to assume', { connections: connections.length });
      }

      let payload: any;
      try { payload = JSON.parse(raw); } catch { return ignored('the body is not JSON'); }

      // Idempotency: dedup by provider delivery id. After the signature, and
      // under a key of its own for an unsigned delivery, so neither a forged
      // nor an unsigned one can use up a real one's id.
      if (deliveryId) {
        const key = verified ? deliveryId : `unsigned:${deliveryId}`;
        const inserted = await db.insert(schema.gitWebhookDeliveries)
          .values({ deliveryId: key, provider })
          .onConflictDoNothing()
          .returning({ deliveryId: schema.gitWebhookDeliveries.deliveryId });
        if (inserted.length === 0) return ignored('already processed');
        claimed = key;
      }

      if (viaApp) {
        const ghEvent = event ?? '';
        const instId = payload?.installation?.id != null ? String(payload.installation.id) : null;

        // Installation lifecycle: connections and their repo lists stay in
        // sync without anyone touching ordi. Uninstall only flips the status –
        // repositories, project bindings and task links survive a reinstall.
        if (ghEvent === 'installation' && instId) {
          // Approved permissions show in Settings at once.
          forgetGithubAppAccess();
          const action: string = payload?.action ?? '';
          if (action === 'created' || action === 'unsuspend' || action === 'new_permissions_accepted') {
            const connectionId = await upsertInstallationConnection({
              installationId: instId,
              accountLogin: payload?.installation?.account?.login ?? '',
            });
            const repos = Array.isArray(payload?.repositories) ? payload.repositories : [];
            await syncInstallationRepos(connectionId, repos.map((r: any) => ({
              externalId: String(r?.id ?? ''),
              fullName: String(r?.full_name ?? ''),
              defaultBranch: 'main',
            })).filter((r: { externalId: string; fullName: string }) => r.externalId && r.fullName));
          } else if (action === 'deleted' || action === 'suspend') {
            await db.update(schema.gitConnections)
              .set({ status: action === 'deleted' ? 'revoked' : 'suspended' })
              .where(eq(schema.gitConnections.installationId, instId));
          }
          return c.json({ ok: true });
        }
        if (ghEvent === 'installation_repositories' && instId) {
          const connectionId = await upsertInstallationConnection({
            installationId: instId,
            accountLogin: payload?.installation?.account?.login ?? '',
          });
          const added = Array.isArray(payload?.repositories_added) ? payload.repositories_added : [];
          await syncInstallationRepos(connectionId, added.map((r: any) => ({
            externalId: String(r?.id ?? ''),
            fullName: String(r?.full_name ?? ''),
            defaultBranch: 'main',
          })).filter((r: { externalId: string; fullName: string }) => r.externalId && r.fullName));
          // Removed repos keep their rows (and task links); events for them
          // simply stop arriving.
          return c.json({ ok: true });
        }

        matched = instId
          ? connections.find((conn) => conn.installationId === instId)
          : undefined;
        if (!matched) return ignored('no connection for this installation – reinstall the app or resync', { installationId: instId });
      }
      if (!matched) return ignored('no connection');

      // Resolve the repositories of this connection and the projects they are bound to.
      const repos = await db.select().from(schema.gitRepositories)
        .where(eq(schema.gitRepositories.connectionId, matched.id));
      const connRepoIds = repos.map((r) => r.id);
      if (connRepoIds.length === 0) return ignored('the connection has no repositories', { connectionId: matched.id });

      const bindings = await db.select().from(schema.projectRepositories)
        .where(inArray(schema.projectRepositories.repositoryId, connRepoIds));
      const boundProjectIds = [...new Set(bindings.map((b) => b.projectId))];
      if (boundProjectIds.length === 0) return ignored('none of the connection\'s repositories is bound to a project', { connectionId: matched.id });

      const repoFullName: string | null =
        payload?.repository?.full_name
        ?? payload?.repository?.path_with_namespace
        ?? payload?.project?.path_with_namespace
        ?? null;
      const repoByName = repoFullName ? repos.find((r) => r.fullName === repoFullName) : undefined;
      const linkRepoId = repoByName?.id ?? repos[0]?.id ?? null;

      // Collect webhook "candidates": pieces of text that may reference tasks.
      const candidates: GitCandidate[] = [];

      // Bitbucket shapes its payloads its own way (`push.changes[]`,
      // `pullrequest`) and names the event only in a header.
      if (provider === 'bitbucket') candidates.push(...bitbucketCandidates(event, payload));

      // Branch (push events, github/gitlab/gitea share `ref`).
      const ref: string | null = typeof payload?.ref === 'string' ? payload.ref : null;
      if (ref && ref.startsWith('refs/heads/')) {
        const branch = ref.slice('refs/heads/'.length);
        const zero = '0000000000000000000000000000000000000000';
        const isCreate = payload?.created === true || payload?.before === zero;
        candidates.push({
          text: branch, type: 'branch',
          event: isCreate ? 'git.branch_created' : null,
          state: null, title: branch, url: null, externalRef: branch,
          author: payload?.pusher?.name ?? payload?.user_name ?? payload?.sender?.login ?? null,
        });
      }

      // Commits (push events).
      const commits = Array.isArray(payload?.commits) ? payload.commits : [];
      for (const cm of commits) {
        const msg: unknown = cm?.message;
        if (typeof msg === 'string' && msg) {
          const externalRef = String(cm?.id ?? cm?.sha ?? '').slice(0, 40) || msg.slice(0, 40);
          candidates.push({
            text: msg, type: 'commit', event: null, state: null,
            title: msg.split('\n')[0]?.slice(0, 200) ?? null,
            url: typeof cm?.url === 'string' ? cm.url : null,
            externalRef,
            author: cm?.author?.name ?? cm?.author?.username ?? null,
          });
        }
      }

      // Pull request (github / gitea).
      const pr = payload?.pull_request;
      if (pr && typeof pr === 'object') {
        const action: string = typeof payload?.action === 'string' ? payload.action : '';
        const merged = pr.merged === true || !!pr.merged_at;
        let event: EventType | null = null;
        let state: string = typeof pr.state === 'string' ? pr.state : 'open';
        if (action === 'opened' || action === 'reopened') { event = 'git.pr_opened'; state = 'open'; }
        else if (action === 'closed') {
          if (merged) { event = 'git.pr_merged'; state = 'merged'; }
          else { event = 'git.pr_closed'; state = 'closed'; }
        }
        candidates.push({
          text: `${pr.title ?? ''}\n${pr.body ?? ''}`, type: 'pr', event, state,
          title: typeof pr.title === 'string' ? pr.title : null,
          url: pr.html_url ?? pr.url ?? null,
          externalRef: String(pr.number ?? pr.id ?? ''),
          author: pr.user?.login ?? null,
        });
      }

      // Merge request (gitlab).
      if (payload?.object_kind === 'merge_request' && payload?.object_attributes) {
        const oa = payload.object_attributes;
        const gaction: string = typeof oa.action === 'string' ? oa.action : '';
        let event: EventType | null = null;
        let state: string = typeof oa.state === 'string' ? oa.state : 'opened';
        if (gaction === 'open' || gaction === 'reopen') { event = 'git.pr_opened'; state = 'open'; }
        else if (gaction === 'merge') { event = 'git.pr_merged'; state = 'merged'; }
        else if (gaction === 'close') { event = 'git.pr_closed'; state = 'closed'; }
        candidates.push({
          text: `${oa.title ?? ''}\n${oa.description ?? ''}`, type: 'pr', event, state,
          title: typeof oa.title === 'string' ? oa.title : null,
          url: typeof oa.url === 'string' ? oa.url : null,
          externalRef: String(oa.iid ?? oa.id ?? ''),
          author: payload?.user?.username ?? payload?.user?.name ?? null,
        });
      }

      // Resolve each task reference to a bound task and record the link + event.
      const linked: string[] = [];
      const unresolved: string[] = [];
      for (const cand of candidates) {
        for (const r of parseTaskRefs(cand.text, { anyCase: cand.type === 'branch' })) {
          const ref = `${r.key}-${r.number}`;
          // No task has a number past Postgres' integer, and asking for one is an error.
          if (r.number > 2_147_483_647) { unresolved.push(`${cand.type} ${ref}`); continue; }
          const [project] = await db.select({ id: schema.projects.id })
            .from(schema.projects)
            .where(and(
              eq(schema.projects.key, r.key),
              inArray(schema.projects.id, boundProjectIds),
              isNull(schema.projects.deletedAt),
            ));
          const [task] = project ? await db.select({ id: schema.tasks.id })
            .from(schema.tasks)
            .where(and(
              eq(schema.tasks.projectId, project.id),
              eq(schema.tasks.number, r.number),
              isNull(schema.tasks.deletedAt),
            )) : [];
          if (!project || !task) { unresolved.push(`${cand.type} ${ref}`); continue; }
          linked.push(`${cand.type} ${ref}`);

          const link = await syncGitLink({
            taskId: task.id, repositoryId: linkRepoId, type: cand.type, externalRef: cand.externalRef,
            title: cand.title, url: cand.url, state: cand.state, author: cand.author,
          });

          // An event marks a transition – a branch appearing, a pull request
          // opening, merging or closing – and fires once per transition, not
          // again for a redelivery (a new delivery id, so not deduplicated
          // above) that says what the row already says.
          if (cand.event && (link.created || link.previousState !== cand.state)) {
            await emit({
              type: cand.event, aggregateType: 'task', aggregateId: task.id,
              // No assigneeIds: the webhook does not know them, and claiming an
              // empty list left the merge notification with nobody to reach.
              payload: { taskId: task.id, projectId: project.id, ref },
              actorId: null, actorType: 'integration',
            });
          }
        }
      }

      // The pull request itself, whether or not it names a task.
      const pullRequests = verified
        ? await handlePullRequestDelivery({ event, payload, connection: matched, repositories: repos })
        : [];

      if (linked.length === 0 && unresolved.length === 0 && pullRequests.length === 0) {
        return ignored('no task ref in the branch name, commit messages or pull request, and nothing new about a pull request', { repository: repoFullName });
      }
      logger.info({ ...delivery, repository: repoFullName, linked, unresolved, pullRequests }, 'git webhook processed');
      return c.json({ ok: true });
    } catch (e) {
      logger.error({ ...delivery, err: e }, 'git webhook failed');
      // Forgotten, so the forge's Redeliver runs it again; what it did write is not announced twice.
      if (claimed) {
        await getDb().db.delete(schema.gitWebhookDeliveries).where(eq(schema.gitWebhookDeliveries.deliveryId, claimed))
          .catch((err) => logger.error({ ...delivery, err }, 'could not forget the failed delivery'));
      }
      return c.json({ ok: true });
    }
  });

  return app;
}
