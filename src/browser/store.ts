// The records that a browser keeps for a session, in IndexedDB.
// A key that cannot be exported can be stored there, and nowhere else.

const RECORDS = "records";

export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  /**
   * Reads and writes in one transaction, so that no change of another tab is lost.
   * `undefined` deletes, and the value that `change` was given stores nothing.
   * The first stored value creates the database, and `change` then runs twice.
   */
  update<T>(key: string, change: (value: T | undefined) => T | undefined): Promise<T | undefined>;
  /** Calls the listener after a change in another tab. Returns the function that stops it. */
  watch(listener: () => void): () => void;
  /** Asks the browser not to clear the data. Firefox asks the person. */
  persist(): Promise<boolean>;
}

/** Without `create`, it gives null when there is no database yet, and leaves none behind. */
function openDatabase(name: string, create: boolean): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    let absent = false;
    request.onupgradeneeded = () => {
      if (create) return void request.result.createObjectStore(RECORDS);
      absent = true;
      // The browser deletes a new database whose first upgrade is aborted.
      request.transaction!.abort();
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => (absent ? resolve(null) : reject(request.error));
  });
}

/** Gives null when the browser refuses to store. A page that only reads creates no database. */
export async function openStore(name: string): Promise<Store | null> {
  const fullName = `checkin:${name}`;
  let database: IDBDatabase | null;
  try {
    database = await openDatabase(fullName, false);
  } catch {
    return null;
  }
  const channel = new BroadcastChannel(fullName);

  return {
    async get<T>(key: string) {
      // Another tab can have created it.
      const opened = (database ??= await openDatabase(fullName, false));
      if (opened === null) return undefined;
      return new Promise<T | undefined>((resolve, reject) => {
        const request = opened.transaction(RECORDS).objectStore(RECORDS).get(key);
        request.onsuccess = () => resolve(request.result as T | undefined);
        request.onerror = () => reject(request.error);
      });
    },

    async update<T>(key: string, change: (value: T | undefined) => T | undefined) {
      database ??= await openDatabase(fullName, false);
      if (database === null && change(undefined) === undefined) return undefined;
      const opened = (database ??= (await openDatabase(fullName, true))!);
      return new Promise<T | undefined>((resolve, reject) => {
        const transaction = opened.transaction(RECORDS, "readwrite");
        const records = transaction.objectStore(RECORDS);
        const request = records.get(key);
        let before: T | undefined;
        let value: T | undefined;
        let failure: unknown;
        request.onsuccess = () => {
          try {
            before = request.result as T | undefined;
            value = change(before);
            if (value === before) return;
            if (value === undefined) records.delete(key);
            else records.put(value, key);
          } catch (error) {
            failure = error;
            transaction.abort();
          }
        };
        transaction.oncomplete = () => {
          if (value !== before) channel.postMessage(null);
          resolve(value);
        };
        transaction.onabort = () => reject(failure ?? transaction.error);
      });
    },

    watch(listener) {
      const heard = () => listener();
      channel.addEventListener("message", heard);
      return () => channel.removeEventListener("message", heard);
    },

    async persist() {
      try {
        return await navigator.storage.persist();
      } catch {
        return false;
      }
    },
  };
}
