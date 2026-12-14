// Run from Rangbot through Bun's stdin so its TypeScript aliases and dependencies resolve there.
import { deepStrictEqual } from "node:assert";
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { timelineDocument } from "$src/engine/timeline/timeline-document";
import { timelinePlan } from "$src/engine/timeline/timeline-plan";
import { recordingSchema, replayTimelineRecording } from "$src/engine/timeline/timeline-recording";
import { timelineRuntime } from "$src/engine/timeline/timeline-runtime";
import { timelineScopes } from "$src/engine/timeline/timeline-scopes";
import { z } from "zod";

const execute = promisify(execFile);
const eventSchema = z.object({
  id: z.string(),
  name: z.string(),
  duration_ms: z.number(),
  icon: z.string().optional(),
  audience: z.string().optional(),
  display_group: z.string().optional(),
  importance: z.string().optional(),
  timing: z.string().optional(),
});
const definitionSchema = eventSchema.extend({ visible: z.boolean() });
const namesSchema = z.record(z.string(), z.string()).default({});
const validationSchema = z.object({
  catalog: z.object({
    phase_names: namesSchema,
    choice_option_names: namesSchema,
    branches: z.array(z.object({ id: z.string(), option_names: namesSchema })),
    events: z.array(definitionSchema.extend({ owner: z.object({ phase: z.string().nullable() }) })),
  }),
});
const replaySchema = z.object({
  recordings: z.record(
    z.string(),
    z.array(
      z.object({
        at_ms: z.number(),
        action: z.string(),
        event: definitionSchema.optional(),
      }),
    ),
  ),
});
const upcomingSchema = eventSchema.extend({
  at_ms: z.number(),
  preview_phase_scope_id: z.string().optional(),
});
const forecastSchema = z.object({
  phase: z.string().nullable(),
  phase_name: z.string().optional(),
  option_name: z.string().optional(),
  events: z.array(upcomingSchema),
  alternatives: z.array(
    z.object({
      current: z.boolean(),
      scope_id: z.string(),
      join_scope_id: z.string().optional(),
      option_name: z.string().optional(),
      choice_id: z.string(),
      choice_at_ms: z.number(),
      option_id: z.string(),
      at_ms: z.number(),
      state: z.string(),
      omitted: z.number(),
      events: z.array(upcomingSchema),
    }),
  ),
});

type Document = ReturnType<typeof timelineDocument.read>;
type Projection = ReturnType<typeof timelineRuntime.project>;
const horizonMs = 10_000;
const fullRows = 10_000;

async function loadFixture(executable: string, file: string) {
  const recording = file.replace(/\.kdl$/, ".json");
  const input = recordingSchema.parse(JSON.parse(await readFile(recording, "utf8")));
  const source = await readFile(file, "utf8");
  const document = timelineDocument.read(source);

  async function run(...args: string[]): Promise<unknown> {
    const { stdout } = await execute(executable, args);
    return JSON.parse(stdout);
  }

  return {
    file,
    document,
    input,
    display: presentation(document),
    validate: async () => validationSchema.parse(await run("validate", file, "--json")),
    compare: async () => replaySchema.parse(await run("compare", file, recording, "--json")),
    forecast: async (cutoff: number, maxRows: number) =>
      forecastSchema.parse(
        await run(
          "forecast",
          file,
          recording,
          "--at-ms",
          String(cutoff),
          "--horizon-ms",
          String(horizonMs),
          "--max-rows",
          String(maxRows),
        ),
      ),
  };
}

type Fixture = Awaited<ReturnType<typeof loadFixture>>;

function names(
  items: readonly { id: string; name?: string | undefined }[],
): Record<string, string> {
  return Object.fromEntries(
    items.flatMap(({ id, name }) => (name === undefined ? [] : [[id, name]])),
  );
}

function presentation(document: Document) {
  const branches = new Map<string, Record<string, string>>();
  for (const scope of timelineScopes(document)) {
    if (scope.kind === "branch") {
      branches.set(scope.body.id, names(scope.body.options));
    }
  }
  const definitions = timelinePlan.eventDefinitions(document).map(({ event, phase }) => ({
    owner: { phase: phase?.id ?? null },
    id: event.id,
    name: event.name,
    visible: event.visible,
    duration_ms: event.durationMs,
    icon: event.icon,
    audience: event.audience,
    display_group: event.displayGroup,
    importance: event.importance,
    timing: event.timing,
  }));
  return {
    definitions,
    phases: names(document.phases),
    choices: names(document.choices.flatMap((choice) => choice.options)),
    branches,
    events: new Map(definitions.map(({ owner: _, ...event }) => [event.id, event])),
  };
}

type Presentation = ReturnType<typeof presentation>;

function checkJson(actual: unknown, expected: unknown, context: string) {
  // Omit undefined optional fields just as the CLI does. JSON object key order is irrelevant.
  deepStrictEqual(actual, JSON.parse(JSON.stringify(expected)), context);
}

async function checkCatalog({ file, display: expected, validate }: Fixture) {
  const { catalog } = await validate();
  checkJson(catalog.phase_names, expected.phases, file + " phase names");
  checkJson(catalog.choice_option_names, expected.choices, file + " choice names");
  deepStrictEqual(catalog.branches.length, expected.branches.size, file + " branch count");
  checkJson(
    Object.fromEntries(catalog.branches.map((branch) => [branch.id, branch.option_names])),
    Object.fromEntries(expected.branches),
    file + " branch names",
  );
  // A shared event has one canonical ID but appears in each phase that can execute it.
  const key = (event: (typeof catalog.events)[number]) =>
    JSON.stringify([event.owner.phase, event.id]);
  const order = (a: (typeof catalog.events)[number], b: (typeof catalog.events)[number]) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
  checkJson(
    catalog.events.sort(order),
    [...expected.definitions].sort(order),
    file + " event definitions",
  );
}

function definition(display: Presentation, id: string) {
  const event = display.events.get(id);
  if (!event) throw new Error(`Unknown event ${id}`);
  return event;
}

function futureEvents(display: Presentation, rows: Projection["rows"], cutoff: number) {
  return rows
    .filter((row) => !row.active && row.remainingMs > 0)
    .map((row) => {
      const { visible: _, ...event } = definition(display, row.eventId);
      return {
        ...event,
        at_ms: cutoff + row.remainingMs,
        preview_phase_scope_id:
          row.previewPhaseScopeId ??
          (row.scopeId.startsWith('["preview",') ? row.scopeId : undefined),
      };
    });
}

function alternatives(display: Presentation, projection: Projection, cutoff: number) {
  return projection.alternatives.map((option) => ({
    current: option.current,
    scope_id: option.scopeId,
    join_scope_id: option.joinScopeId,
    option_name: display.choices[option.optionId],
    choice_id: option.choiceId,
    choice_at_ms: option.choiceAtMs,
    option_id: option.optionId,
    at_ms: option.atMs,
    state: option.state,
    omitted: option.omitted,
    events: futureEvents(display, option.rows, cutoff),
  }));
}

// Main rows and alternatives have independent limits. The overlay also counts
// active and exact-cutoff rows, so only compare limits with matching first slots.
function oneRowChecks(projection: Projection, futureCount: number) {
  const first = projection.rows[0];
  const candidates = projection.alternatives.flatMap((option) => option.rows);
  return {
    main: futureCount > 1 && first !== undefined && !first.active && first.remainingMs > 0,
    options: candidates.length > 1 && candidates.every((row) => row.remainingMs > 0),
  };
}

async function checkForecast(fixture: Fixture, cutoff: number) {
  const { file, input, document, display } = fixture;
  const { frame } = replayTimelineRecording(document, input, cutoff);
  const { phaseId } = frame;
  const forecast = await fixture.forecast(cutoff, fullRows);
  const projection = timelineRuntime.project(frame, { horizonMs, maxRows: fullRows });
  const context = `${file} at ${cutoff}ms`;
  deepStrictEqual(forecast.phase, phaseId ?? null, context + " phase");
  deepStrictEqual(
    forecast.phase_name,
    phaseId === undefined ? undefined : display.phases[phaseId],
    context + " phase name",
  );
  deepStrictEqual(
    forecast.option_name,
    phaseId === undefined ? undefined : display.choices[phaseId],
    context + " option name",
  );
  const expected = futureEvents(display, projection.rows, cutoff);
  checkJson(forecast.events, expected, context + " forecast");
  checkJson(
    forecast.alternatives,
    alternatives(display, projection, cutoff),
    context + " alternatives",
  );

  const checks = oneRowChecks(projection, expected.length);
  if (!checks.main && !checks.options) return;
  const bounded = await fixture.forecast(cutoff, 1);
  const limited = timelineRuntime.project(frame, { horizonMs, maxRows: 1 });
  if (checks.main) {
    checkJson(
      bounded.events,
      futureEvents(display, limited.rows, cutoff),
      context + " one-row forecast",
    );
  }
  if (checks.options) {
    checkJson(
      bounded.alternatives,
      alternatives(display, limited, cutoff),
      context + " one-row alternatives",
    );
  }
}

async function checkReplay({ file, document, input, display, compare }: Fixture) {
  const { events } = replayTimelineRecording(document, input);
  const result = await compare();
  const actual = Object.values(result.recordings)
    .flat()
    .filter((row) => row.action === "event")
    .map((row) => ({ event: row.event, atMs: row.at_ms }));
  const expected = events.map(({ eventId, atMs }) => ({
    event: definition(display, eventId),
    atMs,
  }));
  checkJson(actual, expected, file + " replay");
  return events.length;
}

async function checkFixture(executable: string, file: string) {
  const fixture = await loadFixture(executable, file);
  await checkCatalog(fixture);
  const count = await checkReplay(fixture);
  const { observations, end_ms } = fixture.input;
  const checkpoints = new Set([0, ...observations.map((observation) => observation.at_ms), end_ms]);
  for (const cutoff of checkpoints) {
    await checkForecast(fixture, cutoff);
  }
  process.stdout.write(
    `${path.basename(file)}: ${count} events, catalog, phase checkpoints and forecasts agree\n`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== "--btimeline" || args[2] !== "--fixture") {
    throw new Error(
      'Usage from btimeline: bun --no-install --cwd ../rangbot - --btimeline "$(pwd)/target/debug/btimeline" --fixture "$(pwd)/tests/fixtures/timeline/presentation.kdl" < scripts/rangbot/check-timeline-parity.ts',
    );
  }
  const executable = path.resolve(z.string().parse(args[1]));
  const directory = "tests/fixtures/timeline-contract";
  const files = (await readdir(directory))
    .filter((file) => file.endsWith(".kdl"))
    .map((file) => path.join(directory, file));
  files.push(path.resolve(z.string().parse(args[3])));
  await Promise.all(files.map((file) => checkFixture(executable, file)));
}

await main();
