export interface RequestEvent { method: string; route: string; status: number; durationMs: number }
export interface ErrorEvent { userId: string | null; method: string; route: string; status: number; code: string; message: string }
export function recordRequest(_env: Env, _execution: ExecutionContext, _event: RequestEvent): void {}
export function recordError(_env: Env, _execution: ExecutionContext, _event: ErrorEvent): void {}
export async function cleanTelemetry(_db: D1Database, _now: number): Promise<void> {}
