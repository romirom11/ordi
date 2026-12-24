import { z } from 'zod';
import { idSchema, customFieldsSchema, richTextSchema } from './common';
import { docToText } from '../calc/richtext';
import { intakeFormConfigSchema } from '../calc/intake';
import {
  PROJECT_STATUSES, VISIBILITY, PROJECT_MEMBER_ROLES, REVENUE_SOURCES,
  TASK_STATUS_CATEGORIES, TASK_PRIORITIES, TASK_RELATION_TYPES, CYCLE_STATUSES, ESTIMATE_UNITS,
  LABEL_SCOPES,
} from '../constants';
import type { BudgetPart } from '../calc/budget';

export const PROJECT_BUDGET_PERIODS = ['total', 'month'] as const;

/** Money in one currency, hours, or both; for the whole project or for each month. */
export const projectBudgetInputSchema = z.object({
  period: z.enum(PROJECT_BUDGET_PERIODS).default('total'),
  amount: z.number().min(0.01).max(999_999_999_999).nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/, 'a currency code such as EUR').nullable().optional(),
  hours: z.number().min(0.01).max(99_999_999).nullable().optional(),
})
  .refine((b) => b.amount != null || b.hours != null, { message: 'An amount, hours or both', path: ['amount'] })
  .refine((b) => (b.amount != null) === (b.currency != null), { message: 'An amount and its currency go together', path: ['currency'] });
export type ProjectBudgetInput = z.infer<typeof projectBudgetInputSchema>;

/** A change of a project's budget (PUT /projects/:id/budget): what is left out stays, null removes that part. */
export const projectBudgetChangeSchema = z.object({
  /** For the parts named in this call; with none named, for the whole budget. */
  period: z.enum(PROJECT_BUDGET_PERIODS).optional(),
  amount: z.number().min(0.01).max(999_999_999_999).nullable().optional(),
  /** May be left out when the budget has a currency already. */
  currency: z.string().regex(/^[A-Z]{3}$/, 'a currency code such as EUR').nullable().optional(),
  hours: z.number().min(0.01).max(99_999_999).nullable().optional(),
  /** The `rev` the budget was read with, null when there was none: somebody else's change is then not overwritten. */
  rev: z.string().max(64).nullable().optional(),
})
  .refine((b) => b.period !== undefined || b.amount !== undefined || b.hours !== undefined, { message: 'An amount, hours or a period', path: ['amount'] })
  .refine((b) => b.currency == null || b.amount != null, { message: 'A currency goes with an amount', path: ['currency'] });
export type ProjectBudgetChange = z.infer<typeof projectBudgetChangeSchema>;

/** An accepted change order in a budget: `value` is hours, or money before tax. */
export interface BudgetChange { quoteId: string; number: string; title: string; acceptedOn: string; value: number }

/** One part of a budget, and how it is used. Without a budget for it, only what was used. */
export interface ProjectBudgetHours extends BudgetPart {
  /** What a person set. `budget` is that and the accepted change orders of the period. */
  set: number | null;
  changes: BudgetChange[];
  /** Hours logged as not billable, in the same period: beside the used ones, not in them. */
  notBillable: number;
}
export interface ProjectBudgetMoney extends BudgetPart {
  currency: string;
  set: number;
  changes: BudgetChange[];
  /** Accepted in another currency: they raise nothing. */
  otherChanges: (BudgetChange & { currency: string })[];
  /** used = the value of the billable hours at their own rates + expenses, both in this currency. */
  work: number;
  expenses: number;
  rates: { rate: number; hours: number; amount: number }[];
  /** What the forecast takes an hour ahead for. */
  ratePerHour: number | null;
  /** Not in `used`: billable hours nobody set a rate for, and hours and expenses in other currencies. */
  unratedHours: number;
  /** As in the hours, for the period of the money. */
  notBillable: number;
  otherCurrencies: { currency: string; amount: number }[];
}
/** GET /projects/:id/budget. Keys are absent, not null, for who may not see what they hold. */
export interface ProjectBudgetView {
  projectId: string;
  /** Changes with the budget as this reader sees it; null when they see none. */
  rev: string | null;
  hours: ProjectBudgetHours;
  /** What the forecasts rest on. */
  outlook: { openTasks: number; estimatedTasks: number; hoursLeft: number; hoursPerWeek: number | null };
  /** finance.read. null: no money budget. */
  money?: ProjectBudgetMoney | null;
  /** The workspace has payroll among its expenses and the money is counted without it: that needs finance.read_costs. It does not say whether this project has any. */
  payrollHidden?: true;
  /** finance.read_costs: labour, per currency, for the budget's period; and the margin on the hours when both are in one currency. */
  costs?: { currency: string; amount: number }[];
  margin?: { amount: number; percent: number; currency: string } | null;
}

export const projectInputSchema = z.object({
  /** May be left out with dealId: the project is then named after the deal. */
  name: z.string().min(1).optional(),
  key: z.string().regex(/^[A-Z]{2,5}$/, '2-5 uppercase letters'),
  /** Required – every project has a user-configurable type. "Type requires a client" is validated server-side against the type row. */
  projectTypeId: idSchema,
  companyId: idSchema.nullable().optional(),
  /** The deal the project delivers: linked in the same step, and its title and client are the defaults. Refused when it has a project already. */
  dealId: idSchema.optional(),
  templateSourceId: idSchema.nullable().optional(),
  visibility: z.enum(VISIBILITY).default('workspace'),
  leadId: idSchema.nullable().optional(),
  startDate: z.string().nullable().optional(),
  targetDate: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  estimateUnit: z.enum(ESTIMATE_UNITS).default('hours'),
  customFields: customFieldsSchema.optional(),
  /** The accepted quote the project delivers: it, and the invoice made from it, go to the project. */
  quoteId: idSchema.optional(),
  budget: projectBudgetInputSchema.optional(),
  /** What the project starts with, in this order. A task names its milestone by its place in the list, from 0. */
  milestones: z.array(z.object({
    name: z.string().trim().min(1).max(500),
    targetDate: z.string().nullable().optional(),
  })).max(100).default([]),
  tasks: z.array(z.object({
    title: z.string().trim().min(1).max(500),
    estimate: z.number().min(0).nullable().optional(),
    milestone: z.number().int().min(0).optional(),
  })).max(200).default([]),
})
  .refine((v) => !!v.name || !!v.dealId, { message: 'Required', path: ['name'] })
  .refine((v) => v.tasks.every((t) => t.milestone === undefined || t.milestone < v.milestones.length), { message: 'A task names a milestone that is not in the list', path: ['tasks'] });

/**
 * Project resources (Overview → Resources): links, files and KB pages in one
 * ordered list. Files are added by uploading with entityType "project"
 * (POST /attachments), so only links and pages are created here.
 */
export const PROJECT_RESOURCE_KINDS = ['link', 'file', 'kb_page', 'secret'] as const;
export type ProjectResourceKind = (typeof PROJECT_RESOURCE_KINDS)[number];

/** http(s) only: a resource link is opened by people, never a `javascript:` or `file:` target. */
const resourceUrlSchema = z.string().trim().max(2048).url()
  .refine((v) => /^https?:\/\//i.test(v), 'Only http(s) links');
const resourceLabelSchema = z.string().trim().min(1).max(200);

export const projectResourceInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('link'), label: resourceLabelSchema, url: resourceUrlSchema }),
  z.object({ kind: z.literal('kb_page'), kbPageId: idSchema }),
]);

/** Only a link has a label and url of its own; files rename through PATCH /attachments/:id. */
export const projectResourcePatchSchema = z.object({
  label: resourceLabelSchema.optional(),
  url: resourceUrlSchema.optional(),
});

/** PUT /projects/:id/resources/order – the full ordered list of resource ids. */
export const projectResourceOrderSchema = z.object({
  ids: z.array(idSchema).min(1).max(1000),
});

/** A pin's place among the person's pins, from 0; without one a new pin goes last and an old one stays. */
export const projectPinInputSchema = z.object({ position: z.number().int().min(0).optional() });

export const projectUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  status: z.enum(PROJECT_STATUSES).optional(),
  visibility: z.enum(VISIBILITY).optional(),
  projectTypeId: idSchema.optional(),
  /** Client link; null unlinks. Validated against the type's requiresClient rule server-side. */
  companyId: idSchema.nullable().optional(),
  leadId: idSchema.nullable().optional(),
  startDate: z.string().nullable().optional(),
  targetDate: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  summary: z.string().max(500).optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  labelIds: z.array(idSchema).optional(),
  estimateUnit: z.enum(ESTIMATE_UNITS).optional(),
  customFields: customFieldsSchema.optional(),
  /** Per-project settings; merged (not replaced) with existing keys like estimateUnit. */
  settings: z.object({
    estimateUnit: z.enum(ESTIMATE_UNITS).optional(),
    slackWebhookUrl: z.string().url().nullable().optional(),
    /** Preferred Slack channel id for this project (Slack app posts here). */
    slackChannelId: z.string().nullable().optional(),
    /** Time-boxed cycles (sprints) for this project; off unless a project uses them. */
    cycles: z.boolean().optional(),
  }).partial().optional(),
  version: z.number().int().optional(),
});

/** What to write a project's brief from (POST /deals/:id/project-brief): the chosen quote, and the text as the person has it. */
export const projectBriefInputSchema = z.object({
  /** Left out: the quote the draft proposes. null: none. */
  quoteId: idSchema.nullable().optional(),
  text: z.string().max(100_000).optional(),
});

/** Milestones (project overview checklist). */
export const milestoneInputSchema = z.object({
  name: z.string().min(1),
  targetDate: z.string().nullable().optional(),
  done: z.boolean().default(false),
  position: z.number().int().optional(),
});

export const milestonePatchSchema = z.object({
  name: z.string().min(1).optional(),
  targetDate: z.string().nullable().optional(),
  done: z.boolean().optional(),
  position: z.number().int().optional(),
});

/** Project status updates (health reports). */
export const PROJECT_HEALTH = ['on_track', 'at_risk', 'off_track'] as const;
export type ProjectHealth = (typeof PROJECT_HEALTH)[number];

export const projectUpdatePostSchema = z.object({
  body: richTextSchema,
  health: z.enum(PROJECT_HEALTH).default('on_track'),
});

export const projectUpdatePatchSchema = z.object({
  body: richTextSchema.optional(),
  health: z.enum(PROJECT_HEALTH).optional(),
});

export const projectMemberInputSchema = z.object({
  userId: idSchema,
  role: z.enum(PROJECT_MEMBER_ROLES).default('member'),
  canWriteTasks: z.boolean().default(true),
});

export const taskStatusInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  category: z.enum(TASK_STATUS_CATEGORIES),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a #rrggbb colour').default('#6b7280'),
  /** Omitted on create, the status goes to the end of the board. */
  position: z.number().int().min(0).optional(),
  isDefault: z.boolean().default(false),
});

/** PATCH /projects/:id/task-statuses/order – every status id of the project, in board order. */
export const taskStatusOrderSchema = z.object({
  ids: z.array(idSchema).min(1),
});

export const taskTypeInputSchema = z.object({
  projectId: idSchema.nullable().optional(),
  name: z.string().min(1),
  icon: z.string().default('circle'),
  color: z.string().default('#6b7280'),
  position: z.number().default(0),
});

export const projectTypeInputSchema = z.object({
  name: z.string().min(1),
  icon: z.string().default('folder'),
  color: z.string().default('#6b7280'),
  requiresClient: z.boolean().default(false),
  revenueSource: z.enum(REVENUE_SOURCES).default('client_billing'),
  isDefault: z.boolean().default(false),
  position: z.number().int().default(0),
});

/** PATCH /project-types/order – full ordered list of type ids. */
export const projectTypeOrderSchema = z.object({
  ids: z.array(idSchema).min(1),
});

/**
 * With `assigneeIds` that name only agents: leave the task without a
 * responsible person. Without it the people on the task stay, or whoever gives
 * it to the agent becomes responsible.
 */
const agentOnlySchema = z.boolean().optional();

export const taskInputSchema = z.object({
  projectId: idSchema,
  title: z.string().min(1),
  description: richTextSchema.optional(),
  statusId: idSchema.optional(),
  typeId: idSchema.nullable().optional(),
  priority: z.enum(TASK_PRIORITIES).default('none'),
  parentId: idSchema.nullable().optional(),
  milestoneId: idSchema.nullable().optional(),
  dueDate: z.string().nullable().optional(),
  startDate: z.string().nullable().optional(),
  estimate: z.number().nullable().optional(),
  cycleId: idSchema.nullable().optional(),
  assigneeIds: z.array(idSchema).default([]),
  agentOnly: agentOnlySchema,
  labelIds: z.array(idSchema).default([]),
  /** Who set the task; defaults to the caller, null files it without one. */
  reporterId: idSchema.nullable().optional(),
  customFields: customFieldsSchema.optional(),
  /** The client asked for it: recorded as their request, for the team only. */
  clientRequest: z.boolean().optional(),
});

export const taskUpdateSchema = z.object({
  title: z.string().min(1).optional(),
  description: richTextSchema.optional(),
  statusId: idSchema.optional(),
  typeId: idSchema.nullable().optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  parentId: idSchema.nullable().optional(),
  milestoneId: idSchema.nullable().optional(),
  dueDate: z.string().nullable().optional(),
  startDate: z.string().nullable().optional(),
  estimate: z.number().nullable().optional(),
  cycleId: idSchema.nullable().optional(),
  /** The whole list, or a change to it: what a client that has not seen the latest list sends, so it drops nobody added since. */
  assigneeIds: z.array(idSchema).optional(),
  addAssigneeIds: z.array(idSchema).optional(),
  removeAssigneeIds: z.array(idSchema).optional(),
  agentOnly: agentOnlySchema,
  labelIds: z.array(idSchema).optional(),
  addLabelIds: z.array(idSchema).optional(),
  removeLabelIds: z.array(idSchema).optional(),
  /** Who set the task; null clears it. */
  reporterId: idSchema.nullable().optional(),
  customFields: customFieldsSchema.optional(),
  version: z.number().int().optional(),
}).superRefine((v, ctx) => {
  const lists = [
    ['assigneeIds', 'addAssigneeIds', 'removeAssigneeIds'],
    ['labelIds', 'addLabelIds', 'removeLabelIds'],
  ] as const;
  for (const [all, add, remove] of lists) {
    if (v[all] && (v[add] || v[remove])) {
      ctx.addIssue({ code: 'custom', path: [all], message: `Send either ${all}, the whole list, or ${add} and ${remove}` });
    }
    if (v[add]?.some((id) => v[remove]?.includes(id))) {
      ctx.addIssue({ code: 'custom', path: [add], message: `The same id is in ${add} and ${remove}` });
    }
  }
});

export const taskMoveSchema = z.object({
  targetProjectId: idSchema,
});

export const taskRelationSchema = z.object({
  relatedTaskId: idSchema,
  type: z.enum(TASK_RELATION_TYPES),
});

export const taskLinkSchema = z.object({
  url: z.string().url(),
  title: z.string().min(1),
});

/**
 * The most tasks one bulk edit takes. The whole selection is checked, locked
 * and written in one transaction, so it has to stay a size that transaction
 * can hold; the web sends a larger selection in parts of this size.
 */
export const BULK_TASK_LIMIT = 500;

export const bulkTaskUpdateSchema = z.object({
  taskIds: z.array(idSchema).min(1).max(BULK_TASK_LIMIT, `Edit at most ${BULK_TASK_LIMIT} tasks at once`),
  statusId: idSchema.optional(),
  assigneeIds: z.array(idSchema).optional(),
  agentOnly: agentOnlySchema,
  labelIds: z.array(idSchema).optional(),
  cycleId: idSchema.nullable().optional(),
  milestoneId: idSchema.nullable().optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
}).refine(
  (v) => ['statusId', 'assigneeIds', 'labelIds', 'cycleId', 'milestoneId', 'priority'].some((k) => v[k as keyof typeof v] !== undefined),
  { message: 'Say what to change: a status, assignees, labels, a cycle, a milestone or a priority' },
);

export const commentInputSchema = z.object({
  body: richTextSchema,
  mentions: z.array(idSchema).default([]),
});

/**
 * A question put to one person on a task (the "waiting on" flag). Without an
 * addressee the server picks one: the task's human assignee, its reporter, or
 * the asking agent's owner (see resolveAddressee in the projects service).
 */
export const taskQuestionInputSchema = z.object({
  question: z.string().trim().min(1).max(4000),
  addresseeId: idSchema.optional(),
});

/** Closing a question by hand: optionally the one the caller is looking at. */
export const taskQuestionCloseSchema = z.object({
  questionId: idSchema.optional(),
});

/**
 * A comment rewrite replaces the whole body, so the body has to say something:
 * rich text is `z.any()`, which alone would let a bodyless PATCH – or one with
 * `null`, or an empty document – validate and blank the comment it was meant
 * to fix. The object-level check runs even when the key is absent, which a
 * field-level one on `z.any()` does not, and `docToText` is the same reading
 * of a document the rest of the app uses, so a mention-only comment counts.
 */
export const commentEditSchema = commentInputSchema
  .pick({ body: true })
  .refine((v) => docToText(v.body) !== '', { message: 'body must contain text', path: ['body'] });

/**
 * One reaction toggle. The emoji is stored as the map key on the comment, so
 * it is capped tight – 16 chars fits any emoji sequence (flags, skin tones)
 * but no sentence.
 */
export const reactionToggleSchema = z.object({
  emoji: z.string().trim().min(1).max(16),
});

export const labelInputSchema = z.object({
  name: z.string().min(1),
  color: z.string().default('#6b7280'),
  scope: z.enum(LABEL_SCOPES).default('task'),
});

/** Rename/recolor only – the scope of an existing label never moves. */
export const labelPatchSchema = labelInputSchema.pick({ name: true, color: true }).partial();

export const cycleInputSchema = z.object({
  projectId: idSchema,
  name: z.string().min(1),
  startDate: z.string(),
  endDate: z.string(),
  goal: z.string().nullable().optional(),
});

export const cycleCompleteSchema = z.object({
  moveTo: z.enum(['next_cycle', 'backlog']).default('backlog'),
  nextCycleId: idSchema.nullable().optional(),
});

export const taskViewSchema = z.enum(['list', 'board', 'calendar', 'timeline', 'spreadsheet']);

export const savedViewInputSchema = z.object({
  entityType: z.string(),
  name: z.string().min(1),
  filters: z.record(z.string(), z.unknown()).default({}),
  sort: z.record(z.string(), z.unknown()).default({}),
  layout: taskViewSchema.default('list'),
  isShared: z.boolean().default(false),
  projectId: idSchema.nullable().optional(),
});

export const taskTemplateInputSchema = z.object({
  projectId: idSchema.nullable().optional(),
  name: z.string().min(1),
  definition: z.object({
    titlePattern: z.string().default(''),
    description: richTextSchema.optional(),
    typeId: idSchema.nullable().optional(),
    priority: z.enum(TASK_PRIORITIES).default('none'),
    labelIds: z.array(idSchema).default([]),
    estimate: z.number().nullable().optional(),
    subtasks: z.array(z.object({ title: z.string(), priority: z.enum(TASK_PRIORITIES).default('none') })).default([]),
  }),
});

export const recurringTaskInputSchema = z.object({
  projectId: idSchema,
  templateId: idSchema,
  frequency: z.enum(['daily', 'weekly', 'monthly', 'custom']),
  cron: z.string().nullable().optional(),
  active: z.boolean().default(true),
});

export const projectTemplateInputSchema = z.object({
  name: z.string().min(1),
  definition: z.record(z.string(), z.unknown()),
});

/**
 * A public form submission: answers keyed by field key, checked against the
 * project's form config (calc/intake). The flat built-in keys at the top
 * level are the shape API callers used before the form was configurable,
 * and still count as answers.
 */
export const intakeSubmitSchema = z.object({
  values: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])).optional(),
  requesterName: z.string().optional(),
  requesterEmail: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  honeypot: z.string().optional(),
});

export const intakeAcceptSchema = z.object({
  statusId: idSchema.optional(),
  typeId: idSchema.nullable().optional(),
  assigneeIds: z.array(idSchema).default([]),
});

export const intakeDeclineSchema = z.object({
  reason: z.string().default(''),
  notify: z.boolean().default(false),
});

export const intakeSettingsSchema = z.object({
  formEnabled: z.boolean().optional(),
  mailbox: z.record(z.string(), z.unknown()).nullable().optional(),
  formConfig: intakeFormConfigSchema.optional(),
});
