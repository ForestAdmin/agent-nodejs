import type { QuickJSContext, QuickJSRuntime } from 'quickjs-emscripten';

import { newQuickJSWASMModule } from 'quickjs-emscripten';
import { z } from 'zod';

const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const TIME_LIMIT_MS = 1000;
// Kept small so that deep recursion ends inside the VM, as an error of the code.
const STACK_LIMIT_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 2000;

export const CODE_TIMED_OUT = 'The code ran for more than 1 second.';

const HARNESS = `(payload => {
  const { code, input, now } = JSON.parse(payload);
  const outcome = (name, reason) => ({ name, reason: reason === undefined ? '' : String(reason) });

  return JSON.stringify(new Function('input', 'now', 'outcome', code)(input, now, outcome));
})`;

const ReturnedOutcomeSchema = z.object({ name: z.string().min(1), reason: z.string() });

export type CodeRunResult = { outcome: string; reason: string } | { error: string };

export interface CodeRunRequest {
  code: string;
  input: Record<string, unknown>;
  now: string;
}

function describeThrown(thrown: unknown): string {
  const { name, message } = (thrown ?? {}) as { name?: unknown; message?: unknown };
  const text =
    typeof message === 'string' ? `${String(name)}: ${message}` : String(JSON.stringify(thrown));

  return text.slice(0, MAX_TEXT_LENGTH);
}

function readReturned(returned: unknown): CodeRunResult {
  const parsed = ReturnedOutcomeSchema.safeParse(
    typeof returned === 'string' ? JSON.parse(returned) : undefined,
  );

  if (!parsed.success) return { error: "The code must return outcome('Name', 'why')." };

  return { outcome: parsed.data.name, reason: parsed.data.reason.slice(0, MAX_TEXT_LENGTH) };
}

function evaluate(vm: QuickJSContext, request: CodeRunRequest): CodeRunResult {
  const harness = vm.unwrapResult(vm.evalCode(HARNESS));
  const payload = vm.newString(JSON.stringify(request));

  try {
    const result = vm.callFunction(harness, vm.undefined, payload);

    try {
      return 'value' in result
        ? readReturned(vm.dump(result.value))
        : { error: describeThrown(vm.dump(result.error)) };
    } finally {
      result.dispose();
    }
  } finally {
    payload.dispose();
    harness.dispose();
  }
}

// A module per run: WebAssembly memory never shrinks, so only dropping the module gives it back.
export default async function runCode(request: CodeRunRequest): Promise<CodeRunResult> {
  const quickJS = await newQuickJSWASMModule();
  const deadline = Date.now() + TIME_LIMIT_MS;
  let isTimedOut = false;
  let runtime: QuickJSRuntime | undefined;
  let vm: QuickJSContext | undefined;
  let result: CodeRunResult;

  try {
    runtime = quickJS.newRuntime();
    runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
    runtime.setMaxStackSize(STACK_LIMIT_BYTES);
    runtime.setInterruptHandler(() => {
      isTimedOut ||= Date.now() > deadline;

      return isTimedOut;
    });
    vm = runtime.newContext();
    result = evaluate(vm, request);
  } catch (error) {
    result = { error: describeThrown(error) };
  }

  try {
    vm?.dispose();
    runtime?.dispose();
  } catch {
    result = 'error' in result ? result : { error: 'The code could not be stopped cleanly.' };
  }

  return isTimedOut ? { error: CODE_TIMED_OUT } : result;
}
