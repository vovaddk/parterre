/** The phone's connection to the box office. Everything here may fail; the door works without it. */
import type { ScanAnswer, ScanBatch } from '../../server/door.ts';
import type { SavedList, Scan, Store } from './store.ts';

const ASK_MS = 1_500;
/** After a failure guests are not made to wait for the server until this time has passed. */
const REST_MS = 10_000;
const BATCH = 100;

/** refused: the server answered, but it does not accept what this phone sends. */
export type LinkState = 'online' | 'offline' | 'login' | 'refused';

export class Link {
  state: LinkState = 'online';
  lastSync: Date | undefined;
  /** Scans that the server does not accept. They stay on the phone and do not hold the others back. */
  readonly refused = new Set<string>();
  #restUntil = 0;
  #sending = false;
  readonly #store: Store;
  readonly #device: () => { id: string; name: string };
  readonly #changed: () => void;
  readonly #fetch: typeof fetch;

  constructor(
    store: Store,
    device: () => { id: string; name: string },
    changed: () => void = () => {},
    fetcher: typeof fetch = (...a) => fetch(...a),
  ) {
    this.#store = store;
    this.#device = device;
    this.#changed = changed;
    this.#fetch = fetcher;
  }

  #set(state: LinkState): void {
    this.state = state;
    if (state !== 'online') this.#restUntil = Date.now() + REST_MS;
    this.#changed();
  }

  async #request<T>(url: string, timeout: number, body?: unknown): Promise<T | undefined> {
    try {
      const response = await this.#fetch(url, {
        signal: AbortSignal.timeout(timeout),
        ...(body !== undefined && {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      });
      if (response.status === 401 || response.status === 403) {
        this.#set('login');
        return undefined;
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        this.#set('refused');
        return undefined;
      }
      if (!response.ok) throw new Error(`answered ${response.status}`);
      const answer = (await response.json()) as T;
      this.#set('online');
      return answer;
    } catch {
      this.#set('offline');
      return undefined;
    }
  }

  async #send(scans: Scan[], timeout: number): Promise<ScanAnswer[] | undefined> {
    const { id, name } = this.#device();
    const batch: ScanBatch = {
      deviceId: id,
      deviceName: name,
      sentAt: new Date().toISOString(),
      scans: scans.map(({ id, ticketId, performanceId, scannedAt, letIn }) => ({ id, ticketId, performanceId, scannedAt, letIn })),
    };
    return (await this.#request<{ answers: ScanAnswer[] }>('/api/door/scans', timeout, batch))?.answers;
  }

  /** One guest is standing there, so this gives up quickly. */
  ask = async (scan: Scan): Promise<ScanAnswer | undefined> => {
    if (Date.now() < this.#restUntil) return undefined;
    return (await this.#send([scan], ASK_MS))?.find((a) => a.id === scan.id);
  };

  /** Sends what was decided without the server. Repeating it is harmless: every scan has its own id. */
  async sync(): Promise<void> {
    if (this.#sending) return;
    this.#sending = true;
    let size = BATCH;
    try {
      for (;;) {
        const waiting = (await this.#store.waiting()).filter((s) => !this.refused.has(s.id)).slice(0, size);
        const [first] = waiting;
        if (!first) break;
        const answers = await this.#send(waiting, 15_000);
        if (!answers) {
          if (this.state !== 'refused') return;
          // One of them is the reason. They go one at a time, and the ones refused alone are left out.
          if (waiting.length === 1) this.refused.add(first.id);
          size = 1;
          continue;
        }
        const byId = new Map(answers.map((a) => [a.id, a]));
        const answered = waiting.filter((s) => byId.has(s.id));
        if (answered.length === 0) return;
        await this.#store.saveScans(answered.map((s) => ({ ...s, state: 'sent', answer: byId.get(s.id) })));
      }
      if (this.state === 'online') this.lastSync = new Date();
    } finally {
      this.#sending = false;
      this.#changed();
    }
  }

  async refreshList(performanceId: string, timeout = 15_000): Promise<SavedList | undefined> {
    const list = await this.#request<SavedList>(`/api/door/list?performance=${performanceId}`, timeout);
    if (list) await this.#store.saveList(list);
    return list;
  }

  performances = () => this.#request<{ id: string; title: string; when: string }[]>('/api/door/performances', 10_000);
}
