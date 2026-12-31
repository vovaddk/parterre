/** What a door phone keeps for itself: ticket lists, its own scans and its name. */
import type { PublicKeys } from '../../lib/ticket-code.ts';
import type { DoorList, ScanAnswer } from '../../server/door.ts';

export type SavedList = DoorList & { keys: PublicKeys };

export interface Scan {
  id: string;
  ticketId: string;
  performanceId: string;
  seat: string;
  /** The start in the list at that moment. After a move the ticket is good for the new evening. */
  evening: string;
  scannedAt: string;
  letIn: boolean;
  /** asking: no answer yet. waiting: let in without the server, not sent yet. sent: the server has it. */
  state: 'asking' | 'waiting' | 'sent';
  answer?: ScanAnswer | undefined;
}

const done = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

export class Store {
  readonly #db: IDBDatabase;
  private constructor(db: IDBDatabase) {
    this.#db = db;
  }

  static async open(factory: IDBFactory = indexedDB, name = 'parterre-door'): Promise<Store> {
    const request = factory.open(name, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('lists', { keyPath: 'performanceId' });
      db.createObjectStore('settings');
      const scans = db.createObjectStore('scans', { keyPath: 'id' });
      scans.createIndex('ticket', 'ticketId');
      scans.createIndex('state', 'state');
      scans.createIndex('performance', 'performanceId');
    };
    return new Store(await done(request));
  }

  /** Resolves only after the transaction is on the disk, because a green screen follows it. */
  async #write(store: string, work: (s: IDBObjectStore) => void): Promise<void> {
    const t = this.#db.transaction(store, 'readwrite', { durability: 'strict' });
    work(t.objectStore(store));
    await new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onabort = () => reject(t.error);
    });
  }
  #read<T>(store: string, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return done(work(this.#db.transaction(store).objectStore(store)));
  }

  saveList = (list: SavedList) => this.#write('lists', (s) => s.put(list));
  list = (id: string) => this.#read<SavedList | undefined>('lists', (s) => s.get(id));
  lists = () => this.#read<SavedList[]>('lists', (s) => s.getAll());

  saveScans = (scans: Scan[]) =>
    this.#write('scans', (s) => {
      for (const scan of scans) s.put(scan);
    });
  scansOf = (ticketId: string) => this.#read<Scan[]>('scans', (s) => s.index('ticket').getAll(ticketId));
  scansFor = (performanceId: string) =>
    this.#read<Scan[]>('scans', (s) => s.index('performance').getAll(performanceId));
  waiting = () => this.#read<Scan[]>('scans', (s) => s.index('state').getAll('waiting'));

  setting = <T>(key: string) => this.#read<T | undefined>('settings', (s) => s.get(key));
  saveSetting = (key: string, value: unknown) => this.#write('settings', (s) => s.put(value, key));

  /** At log out. The caller has made sure that nothing is waiting to be sent. */
  async forgetTickets(): Promise<void> {
    await this.#write('lists', (s) => s.clear());
    await this.#write('scans', (s) => s.clear());
  }
}
