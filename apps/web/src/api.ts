import type {
  Assertion,
  Call,
  CallPage,
  DncRegistration,
  DncRegistrationCreate,
  Entity,
  EntityPage,
  EvidenceRecord,
  Finding,
  MockDataResult,
  Observation,
  Pairing,
  Problem,
} from "@spamlog/api";

const TOKEN_KEY = "spamlog.token";
declare const __ENV_TOKEN__: string | null;

/** A token typed in at sign-in, if any. */
export function storedToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

/** The signed-in token, else the one from .env (development only). */
export function getToken(): string | null {
  return storedToken() ?? __ENV_TOKEN__;
}

export function setToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Storage unavailable: the token lasts for this page only.
  }
  memoryToken = token ?? __ENV_TOKEN__;
}

let memoryToken: string | null = getToken();

export class ApiProblem extends Error {
  constructor(
    readonly status: number,
    readonly problem: Problem | null,
  ) {
    super(problem?.detail ?? problem?.title ?? `HTTP ${status}`);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      ...init,
      headers: {
        ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}),
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new ApiProblem(0, null);
  }
  if (res.status === 502 || res.status === 504) throw new ApiProblem(0, null);
  if (!res.ok) {
    let problem: Problem | null = null;
    try {
      problem = (await res.json()) as Problem;
    } catch {
      // Not a problem document.
    }
    throw new ApiProblem(res.status, problem);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const qs = (params: Record<string, string | number | undefined>) => {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== "");
  return entries.length ? `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)]))}` : "";
};

export type CallFilters = { attribution?: string; entity_id?: string; intake_status?: string };

/** Fetches a stored file with the token and hands it to the browser as a download. */
export async function downloadFile(sha256: string, filename: string) {
  const res = await fetch(`/api/blobs/${sha256}/content`, { headers: memoryToken ? { authorization: `Bearer ${memoryToken}` } : {} });
  if (!res.ok) {
    let problem: Problem | null = null;
    try {
      problem = (await res.json()) as Problem;
    } catch {
      // Not a problem document.
    }
    throw new ApiProblem(res.status, problem);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const api = {
  calls: (f: CallFilters, cursor?: string) => request<CallPage>(`/calls${qs({ ...f, limit: 100, cursor })}`),
  call: (id: string) => request<Call>(`/calls/${id}`),
  observations: (id: string) => request<{ items: Observation[] }>(`/calls/${id}/observations`),
  assertions: (id: string) => request<{ items: Assertion[] }>(`/calls/${id}/assertions`),
  evidence: (id: string) => request<{ items: EvidenceRecord[] }>(`/calls/${id}/evidence`),
  entities: (q?: string, cursor?: string) => request<EntityPage>(`/entities${qs({ q, limit: 200, cursor, include_merged: "true" })}`),
  entity: (id: string) => request<Entity>(`/entities/${id}`),
  findings: () => request<{ items: Finding[] }>("/findings"),
  pair: () => request<Pairing>("/pairings", { method: "POST" }),
  addMockData: (calls: number) => request<MockDataResult>("/dev/mock-data", { method: "POST", body: JSON.stringify({ calls }) }),
  flushMockData: () => request<MockDataResult>("/dev/mock-data", { method: "DELETE" }),
  registrations: () => request<{ items: DncRegistration[] }>("/dnc-registrations"),
  addRegistration: (body: DncRegistrationCreate) =>
    request<DncRegistration>("/dnc-registrations", { method: "POST", body: JSON.stringify(body) }),
  deleteRegistration: (id: string) => request<void>(`/dnc-registrations/${id}`, { method: "DELETE" }),
};

/** Every entity, following cursors. Used to show names next to IDs. */
export async function allEntities(): Promise<Entity[]> {
  const out: Entity[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.entities(undefined, cursor);
    out.push(...page.items);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return out;
}

/** Every call matching the filters, following cursors. */
export async function allCalls(f: CallFilters): Promise<Call[]> {
  const out: Call[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.calls(f, cursor);
    out.push(...page.items);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return out;
}
