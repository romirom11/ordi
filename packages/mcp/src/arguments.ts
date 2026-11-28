/**
 * Tool arguments are checked as strictly as they are advertised. The catalog
 * declares each tool's arguments as a plain zod shape, and a plain z.object
 * strips keys it does not know: a call with a misspelled argument
 * (`titel` for `title`) passed validation, did nothing with the value and
 * reported success. The model had no way to tell.
 *
 * So every tool, as it registers, gets its input schema rebuilt with every
 * object in it strict – nested ones too, such as invoice items or task links.
 * An unknown key fails validation, and the failure names it together with the
 * arguments that object accepts. The advertised JSON schema already said
 * `additionalProperties: false`; now the server holds to it.
 *
 * Nullability is left exactly as each field declares it: on some fields null
 * means something (update_task parentId: null makes the task top-level), so
 * strictness is about unknown keys only.
 *
 * The SDK turns a failed parse into a tool error result (isError) carrying the
 * error's message. A zod error's message is its issues as JSON, so the parse is
 * wrapped to give a sentence per issue instead.
 */
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z, ZodError, type ZodIssue, type ZodTypeAny } from 'zod';

/** `links[0].url`, or `` for the arguments themselves. */
function pathText(path: readonly (string | number)[]): string {
  return path.reduce<string>((out, key) => (
    typeof key === 'number' ? `${out}[${key}]` : out ? `${out}.${key}` : key
  ), '');
}

function unknownKeysMessage(keys: readonly string[], path: readonly (string | number)[], accepted: readonly string[]): string {
  const where = pathText(path);
  const names = keys.map((k) => (where ? `${where}.${k}` : k)).join(', ');
  const noun = keys.length === 1 ? 'argument' : 'arguments';
  const list = accepted.length ? accepted.join(', ') : 'none';
  return `Unknown ${noun} ${names}. Accepted ${where ? `fields of ${where}` : 'arguments'}: ${list}.`;
}

type Def = Record<string, unknown> & { typeName?: string };

/**
 * The same schema with every object in it strict. Wrappers (optional,
 * nullable, default, arrays, unions, records, effects) are rebuilt around
 * their strict inner schema with the rest of their definition – descriptions,
 * checks, defaults – kept as is. Anything else is returned untouched.
 *
 * Types are told apart by `_def.typeName`, not instanceof, so a schema built
 * with another copy of zod (e.g. one imported from @ordi/shared) is handled
 * the same.
 */
/** A lazy schema rebuilt once, so a recursive schema reuses itself instead of recursing forever. */
const strictLazies = new WeakMap<ZodTypeAny, ZodTypeAny>();

export function strictSchema<T extends ZodTypeAny>(schema: T): T {
  const def = schema._def as Def | undefined;
  if (!def) return schema;
  const rebuild = (changes: Record<string, unknown>): T => {
    const Ctor = schema.constructor as new (def: Def) => T;
    return new Ctor({ ...def, ...changes });
  };
  switch (def.typeName) {
    case 'ZodObject': {
      const object = schema as unknown as z.AnyZodObject;
      const shape = Object.fromEntries(Object.entries(object.shape as Record<string, ZodTypeAny>)
        .map(([key, field]) => [key, strictSchema(field)]));
      const accepted = Object.keys(shape);
      const ownMap = def.errorMap as z.ZodErrorMap | undefined;
      const errorMap: z.ZodErrorMap = (issue, ctx) => (issue.code === 'unrecognized_keys'
        ? { message: unknownKeysMessage(issue.keys, issue.path, accepted) }
        : ownMap ? ownMap(issue, ctx) : { message: ctx.defaultError });
      // passthrough() or a catchall is a deliberate "any further key" – leave such an object open.
      const catchall = def.catchall as ZodTypeAny | undefined;
      const hasCatchall = Boolean(catchall && catchall._def?.typeName !== 'ZodNever');
      const open = def.unknownKeys === 'passthrough' || hasCatchall;
      return rebuild({
        shape: () => shape,
        // The object stays open, but what a catchall admits is held to the same rule.
        ...(hasCatchall ? { catchall: strictSchema(catchall!) } : {}),
        ...(open ? {} : { unknownKeys: 'strict', errorMap }),
      });
    }
    case 'ZodOptional':
    case 'ZodNullable':
    case 'ZodDefault':
    case 'ZodCatch':
    case 'ZodReadonly':
      return rebuild({ innerType: strictSchema(def.innerType as ZodTypeAny) });
    case 'ZodBranded':
    case 'ZodArray':
      return rebuild({ type: strictSchema(def.type as ZodTypeAny) });
    case 'ZodRecord':
      return rebuild({ valueType: strictSchema(def.valueType as ZodTypeAny) });
    case 'ZodUnion':
      return rebuild({ options: (def.options as ZodTypeAny[]).map(strictSchema) });
    case 'ZodDiscriminatedUnion': {
      // The lookup map points at the options themselves: rebuild both alike.
      const rebuilt = new Map<ZodTypeAny, ZodTypeAny>((def.options as ZodTypeAny[]).map((o) => [o, strictSchema(o)]));
      const optionsMap = new Map([...(def.optionsMap as Map<unknown, ZodTypeAny>)].map(([value, o]) => [value, rebuilt.get(o) ?? strictSchema(o)]));
      return rebuild({ options: [...rebuilt.values()], optionsMap });
    }
    case 'ZodLazy': {
      const known = strictLazies.get(schema);
      if (known) return known as T;
      const getter = def.getter as () => ZodTypeAny;
      let inner: ZodTypeAny | undefined;
      const lazy = rebuild({ getter: () => (inner ??= strictSchema(getter())) });
      strictLazies.set(schema, lazy);
      return lazy;
    }
    case 'ZodEffects':
      return rebuild({ schema: strictSchema(def.schema as ZodTypeAny) });
    // Intersections are left alone: each side made strict would refuse the
    // other side's keys. No tool declares one today.
    default:
      return schema;
  }
}

/** One clause per issue, each naming the argument it is about. */
export function issuesText(issues: readonly ZodIssue[]): string {
  return issues.map((issue) => {
    const message = issue.message.replace(/\.$/, '');
    if (issue.code === 'unrecognized_keys') return message;
    const where = pathText(issue.path);
    return where ? `${where}: ${message}` : message;
  }).join('; ');
}

/** A ZodError whose message is the readable issue list rather than JSON. */
class ArgumentsError extends ZodError {
  override get message(): string {
    return `${issuesText(this.issues)}. Nothing was changed; call again with the arguments fixed.`;
  }
}

function readableErrors<T extends ZodTypeAny>(schema: T): T {
  const parse = schema.safeParse.bind(schema);
  const parseAsync = schema.safeParseAsync.bind(schema);
  const readable = <R extends z.SafeParseReturnType<unknown, unknown>>(result: R): R => (
    result.success ? result : { ...result, error: new ArgumentsError(result.error.issues) }
  );
  Object.assign(schema, {
    safeParse: (data: unknown, params?: Partial<z.ParseParams>) => readable(parse(data, params)),
    safeParseAsync: async (data: unknown, params?: Partial<z.ParseParams>) => readable(await parseAsync(data, params)),
  });
  return schema;
}

/** The input schema a tool is actually validated with: strict, with readable failures. */
export function strictInputSchema<T extends ZodTypeAny>(schema: T): T {
  return readableErrors(strictSchema(schema));
}

function isEmptyObject(schema: object): boolean {
  const def = (schema as { _zod?: { def?: { type?: string; shape?: object } } })._zod?.def;
  return def?.type === 'object' && Object.keys(def.shape ?? {}).length === 0;
}

/**
 * From here on, every server.tool() registration validates its arguments
 * strictly. Applied once in buildServer, like annotateTools, so the catalog's
 * ~95 shapes stay as they are written.
 */
export function refuseUnknownArguments(server: McpServer): void {
  const register = server.tool.bind(server) as (name: string, ...rest: unknown[]) => RegisteredTool;
  server.tool = ((name: string, ...rest: unknown[]) => {
    const tool = register(name, ...rest);
    // A tool without arguments gets the SDK's own empty object, built with
    // zod 4 mini; swap it for an empty strict one so it refuses arguments too.
    if (tool.inputSchema && '_zod' in tool.inputSchema && isEmptyObject(tool.inputSchema)) {
      tool.inputSchema = z.object({}) as unknown as typeof tool.inputSchema;
    }
    if (tool.inputSchema) tool.inputSchema = strictInputSchema(tool.inputSchema as unknown as ZodTypeAny) as unknown as typeof tool.inputSchema;
    return tool;
  }) as McpServer['tool'];
}
