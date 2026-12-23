import { z } from 'zod';
import { MODULE_KEYS } from '../constants';
import { sessionClientSchema } from './auth';

/** First-run setup (POST /setup): creates the owner + baseline config. */
export const setupSchema = z.object({
  workspaceName: z.string().min(1),
  name: z.string().min(1),
  email: z.string().email(),
  password: z.string().min(8),
  /** "Do you work alone or with a team?" Left out by older clients: a team. */
  workStyle: z.enum(['solo', 'team']).default('team'),
  /** Which client is setting up, as in loginSchema. */
  client: sessionClientSchema.optional(),
});
export type SetupInput = z.input<typeof setupSchema>;

/** Enabled modules map: { moduleKey: boolean }. Missing key or true = enabled. */
export const modulesSchema = z.record(z.enum(MODULE_KEYS), z.boolean());

/** Third-party integration config. Secrets are masked in non-privileged GET. */
export const integrationsSchema = z.object({
  slackWebhookUrl: z.string().url().nullable().optional(),
});

/**
 * Invoice branding rendered on the public invoice page and PDF, plus the text
 * every new invoice/quote starts with (defaultNotes/defaultTerms) so the
 * same payment terms are not retyped per document.
 */
/**
 * A bank account invoices are paid to (Settings → Invoices). The first account
 * in a currency is the default for invoices paid in that currency.
 */
export const paymentAccountSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().max(120).default(''),
  currency: z.string().length(3),
  details: z.string().min(1).max(4000),
});

export const invoiceSettingsSchema = z.object({
  accentColor: z.string().max(32).nullable().optional(),
  footerNote: z.string().max(2000).nullable().optional(),
  /** The single payment text used before accounts existed; printed only while there are none. */
  paymentDetails: z.string().max(4000).nullable().optional(),
  paymentAccounts: z.array(paymentAccountSchema).max(20).optional(),
  showLogo: z.boolean().optional(),
  defaultNotes: z.string().max(4000).nullable().optional(),
  defaultTerms: z.string().max(4000).nullable().optional(),
});
export type InvoiceSettings = z.infer<typeof invoiceSettingsSchema>;

/**
 * The issuer's own requisites (workspace_settings.legal_details): printed in
 * the "From" block of every invoice and quote. All free text – a legal name,
 * a tax id (ЄДРПОУ / VAT), a multi-line address, contact email and phone.
 */
export const legalDetailsSchema = z.object({
  legalName: z.string().max(300).nullable().optional(),
  taxId: z.string().max(100).nullable().optional(),
  address: z.string().max(1000).nullable().optional(),
  email: z.string().max(200).nullable().optional(),
  phone: z.string().max(100).nullable().optional(),
});
export type LegalDetails = z.infer<typeof legalDetailsSchema>;

/** PATCH /settings/workspace – all fields optional. */
export const workspaceSettingsUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  logo: z.string().nullable().optional(),
  legalDetails: legalDetailsSchema.optional(),
  workingDays: z.array(z.number().int()).optional(),
  defaultCurrency: z.string().optional(),
  defaultBillable: z.boolean().optional(),
  defaultEstimateUnit: z.string().optional(),
  sensitiveAuditRetentionMonths: z.number().int().optional(),
  /** The IANA zone schedules are read in (automations): Europe/Kyiv unless set. */
  timezone: z.string().trim().min(1).max(64).refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz }).format();
      return true;
    } catch {
      return false;
    }
  }, 'Not a time zone').optional(),
  /** Percentage points a rubric may stray from its target share before the rubric balance marks it drifting. */
  contentRubricDriftPp: z.number().int().min(1).max(100).optional(),
  /** The local hour (workspace time zone) each person's digest of tomorrow's publications goes out. */
  contentDigestHour: z.number().int().min(0).max(23).optional(),
  modules: modulesSchema.optional(),
  /** Present the workspace for one person. Refused while more than one person is in it or invited. */
  soloMode: z.boolean().optional(),
  integrations: integrationsSchema.optional(),
  invoiceSettings: invoiceSettingsSchema.optional(),
  /** Send the daily anonymous usage statistics (docs/telemetry.md). */
  telemetryEnabled: z.boolean().optional(),
});

/**
 * Integration settings editable from the UI (Settings → Integrations).
 * Secrets are write-only: the API never returns them, so an omitted or empty
 * secret means "keep whatever is stored".
 */
export const integrationsConfigSchema = z.object({
  smtp: z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    secure: z.boolean(),
    user: z.string().default(''),
    pass: z.string().optional(),
    from: z.string().min(1),
  }).optional(),
  github: z.object({
    clientId: z.string(),
    clientSecret: z.string().optional(),
  }).optional(),
  githubApp: z.object({
    appId: z.string(),
    slug: z.string(),
    privateKey: z.string().optional(),
    webhookSecret: z.string().optional(),
    htmlUrl: z.string().optional(),
  }).optional(),
  slack: z.object({
    clientId: z.string(),
    clientSecret: z.string().optional(),
    signingSecret: z.string().optional(),
  }).optional(),
});
export type IntegrationsConfigInput = z.infer<typeof integrationsConfigSchema>;

/**
 * A mail sender (Settings → Email): an address ordi sends from and the SMTP
 * login that carries it. The password is write-only like every other secret:
 * an omitted or empty one keeps what is stored.
 */
export const mailSenderInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  from: z.string().trim().min(3).max(200),
  replyTo: z.string().trim().max(200).optional().or(z.literal('')),
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  secure: z.boolean(),
  user: z.string().trim().max(255).default(''),
  pass: z.string().max(1000).optional(),
});
export type MailSenderInput = z.infer<typeof mailSenderInputSchema>;
export const mailSenderUpdateSchema = mailSenderInputSchema.partial();

/** Which sender carries system mail and which is the default for invoices and quotes. */
export const mailRolesSchema = z.object({
  system: z.string().min(1).nullable().optional(),
  invoices: z.string().min(1).nullable().optional(),
});
