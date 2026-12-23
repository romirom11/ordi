import { z } from 'zod';
import { idSchema } from './common';

export const timeEntryInputSchema = z.object({
  taskId: idSchema,
  startedAt: z.string(),
  durationSeconds: z.number().int().min(0),
  note: z.string().default(''),
  billable: z.boolean().optional(),
});

export const timeEntryUpdateSchema = z.object({
  startedAt: z.string().optional(),
  durationSeconds: z.number().int().min(0).optional(),
  note: z.string().optional(),
  billable: z.boolean().optional(),
  version: z.number().int().optional(),
});

export const timerStartSchema = z.object({
  taskId: idSchema,
  note: z.string().default(''),
});

export const projectRateInputSchema = z.object({
  projectId: idSchema,
  userId: idSchema.nullable().optional(),
  hourlyRate: z.number().min(0),
  /** Omitted: an existing rate keeps its currency, a new one takes the client's. */
  currency: z.string().length(3).optional(),
});

/** Price the project's unbilled hours that have no rate with the rates it has now. */
export const applyRatesSchema = z.object({ projectId: idSchema });

export const timeReportQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  groupBy: z.enum(['project', 'user', 'company', 'task']).default('project'),
  billable: z.enum(['all', 'billable', 'nonbillable']).default('all'),
  projectId: idSchema.optional(),
  userId: idSchema.optional(),
  taskId: idSchema.optional(),
  /** A company id, or `internal` for the projects with no client. */
  companyId: z.union([idSchema, z.literal('internal')]).optional(),
});
