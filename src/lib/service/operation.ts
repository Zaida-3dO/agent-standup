// How one service operation is declared. See docs/plans/SCHEMA.md §22.
//
// `defineOperation` is the only way to make one, and the registry is the
// only way to reach one, so "the set of operations" is a value the process
// holds rather than a list a document claims. That matters because the
// conformance harness iterates the registry to decide what every adapter
// must expose: a list maintained by hand would be wrong the first time
// someone forgot to add a row, and the harness would report full coverage
// of a smaller set than exists.
import type { z } from "zod";
import type { ServiceContext } from "./context";

/**
 * What an operation does to the world.
 *
 * `read` and `write` are separated because §22's waiver rule turns on it:
 * an adapter may waive an operation, but no adapter exposing any write may
 * waive an operation a guard can reject — so an adapter is read-only by
 * declaration or fully covered, with nothing in between. That rule needs to
 * ask an operation which kind it is.
 */
export type OperationKind = "read" | "write";

/**
 * A rule an operation enforces that its schema cannot state.
 *
 * JSON Schema — and therefore every `inputSchema` a client is shown — can
 * say a field's type, its enum, and whether it is required *unconditionally*.
 * It cannot say "required only when another field holds a particular value",
 * and it cannot say anything at all about a check that runs against the
 * database. Both kinds exist here: `create_item` requires `originPersonId`
 * only when `originType` is `person`, and `complete_item`'s summary is
 * validated for cardinality and conditional presence by a runtime validator.
 * A caller reading a complete, correct schema still cannot see either, which
 * is why they are discovered by being refused.
 *
 * A rule is declared **at the same site as the check it describes** — beside
 * the `.refine()`, or beside the constant the validator reads — rather than
 * in a document listing every operation's rules. A second file would be a
 * second source of truth, and the first thing it would do is drift.
 */
export interface OperationRule {
  /**
   * The fields the rule is about. These match the `fields` a refusal of this
   * rule carries, so a caller that has been refused can find the rule that
   * refused it without matching on prose.
   */
  readonly fields: readonly string[];
  /** The rule, stated as a caller needs to satisfy it. One or two sentences. */
  readonly rule: string;
}

/**
 * What a caller has to know to make a valid call, beyond the schema.
 *
 * Optional on an operation: most operations are fully described by their
 * schema, and inventing a contract for those would be noise. An operation
 * declares one when it enforces something a schema cannot carry.
 */
export interface OperationContract {
  /** The rules JSON Schema cannot express. */
  readonly rules: readonly OperationRule[];
  /**
   * Fields that read as optional in the schema but are enforced after it,
   * mapped to a short phrase naming the condition.
   *
   * The advertised schema and the rules array must not contradict each
   * other. A field that Zod has to leave `.optional()` — because what makes
   * it required is a fact the parse cannot see, such as what the calling
   * session declared at registration — would otherwise advertise
   * `"required": false` while `rules` calls it required in practice. Each
   * statement is true of a different moment, and the payload reads as a
   * contradiction, with the schema being the half callers read first.
   *
   * Declared here so the marker and the rule that explains it are written in
   * one place, by the operation that enforces them. `describe_tool` renders
   * this onto the field descriptor; nothing infers it.
   *
   * Keep the phrase short and conditional — it is rendered inline next to
   * the field, not as a second rule. The full account belongs in `rules`.
   */
  readonly conditionallyRequired?: Readonly<Record<string, string>>;
  /**
   * A minimal call that satisfies every rule above, as an illustration.
   * Deliberately a value rather than prose: a caller copies it.
   */
  readonly example?: Readonly<Record<string, unknown>>;
  /**
   * Further complete calls, for an operation whose rules make one example
   * unrepresentative.
   *
   * Most operations need only `example`. One is not enough when a field
   * *selects between* mutually exclusive shapes — `complete_item`'s `to`
   * decides whether `shipped` or `decision` is the mandatory field, so a
   * caller shown only the delivery shape will copy it into a non-delivery
   * close and be refused. Each entry is held to the same standard as
   * `example`: a real call the operation's own schema accepts.
   */
  readonly examples?: readonly Readonly<Record<string, unknown>>[];
}

/**
 * A declared service operation.
 *
 * The input schema lives here rather than in each adapter, which is what
 * makes "identical rejections" achievable at all: every adapter parses the
 * same schema through the same call, so an invalid input is refused with
 * the same code and the same offending fields whichever door it came in.
 */
export interface Operation<
  Name extends string = string,
  Input = unknown,
  Output = unknown,
  Raw = unknown,
> {
  readonly name: Name;
  readonly kind: OperationKind;
  /** One line, as a tool description or `--help` line would read it. */
  readonly summary: string;
  /**
   * The rules a caller cannot read off the schema. Absent when the schema
   * says everything — see `OperationContract`.
   */
  readonly contract?: OperationContract;
  /**
   * The schema. Its *parsed* type is `Input`; the type it accepts, `Raw`,
   * is a separate parameter.
   *
   * The two are not the same type and the difference is load-bearing: a
   * schema using `.default()` accepts a value that omits the field and
   * produces one where it is present. Collapsing them — the one-argument
   * `z.ZodType<Input>` — makes every such schema unassignable, so the only
   * operations that could be declared would be those whose input needs no
   * defaulting at all. `Raw` is inferred at the definition site and
   * matters to nobody downstream, because everything past `safeParse` sees
   * `Input`.
   */
  readonly input: z.ZodType<Input, z.ZodTypeDef, Raw>;
  /**
   * The body, run inside the transaction with the call's one snapshot
   * already resolved. It receives no client and opens no transaction.
   */
  readonly handler: (ctx: ServiceContext, input: Input) => Promise<Output>;
  /** A longer transaction budget than ordinary calls get, for whole-board work. */
  readonly transactionTimeoutMs?: number;
}

/**
 * Declares an operation.
 *
 * A function rather than an object literal so the name is captured as a
 * literal type: `defineOperation({ name: "get_item", ... })` has type
 * `Operation<"get_item", …>`, and the registry's key type is derived from
 * those literals. An adapter map typed by that key cannot compile while it
 * is missing an operation, which is the compile-time half of §22's
 * completeness assertion.
 */
export function defineOperation<const Name extends string, Input, Output, Raw>(
  operation: Operation<Name, Input, Output, Raw>,
): Operation<Name, Input, Output, Raw> {
  return Object.freeze(operation);
}

/**
 * The one thing the runtime asks a schema to do.
 *
 * The erased operation type below cannot say `z.ZodType<…>` for its schema:
 * Zod's class is invariant in the type it accepts, so no substitution of
 * that parameter is assignable from every concrete schema — an operation
 * taking `{ title: string }` and one taking `{}` have no common `ZodType`
 * supertype. Naming the capability instead of the class sidesteps that, and
 * is anyway the more honest statement of the dependency: the runtime parses
 * and reads issues, and uses nothing else Zod offers.
 */
export interface ParsesInput {
  safeParse(
    value: unknown,
  ):
    { success: true; data: unknown } | { success: false; error: { issues: readonly z.ZodIssue[] } };
}

/**
 * An operation with its type parameters erased, as the registry stores it.
 *
 * Erased asymmetrically, because the input appears in both a covariant
 * position (the schema) and a contravariant one (the handler's parameter):
 * parsing yields `unknown`, and the handler accepts `never`. That is honest
 * about what an erased operation can be used for — you may parse with it,
 * and you may only call it with something that parse already produced.
 */
export interface AnyOperation {
  readonly name: string;
  readonly kind: OperationKind;
  readonly summary: string;
  readonly contract?: OperationContract;
  readonly input: ParsesInput;
  readonly handler: (ctx: ServiceContext, input: never) => Promise<unknown>;
  readonly transactionTimeoutMs?: number;
}
