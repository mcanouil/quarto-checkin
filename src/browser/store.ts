// The records that a browser keeps for a session, in IndexedDB.
// A key that cannot be exported can be stored there, and nowhere else.

const RECORDS = "records";

export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  /**
   * Reads and writes in one transaction, so that no change of another tab is lost.
   * `undefined` deletes, and the value that `change` was given stores nothing.
   */
  update<T>(key: string, change: (value: T | undefined) => T | undefined): Promise<T | undefined>;
  /** Calls the listener after a change in another tab. Returns the function that stops it. */
  watch(listener: () => void): () => void;
  /** Asks the browser not to clear the data. Firefox asks the person. */
  persist(): Promise<boolean>;
}

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(RECORDS);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Gives null when the browser refuses to store. */
export async function openStore(name: string): Promise<Store | null> {
  const fullName = `checkin:${name}`;
  let database: IDBDatabase;
  try {
    database = await openDatabase(fullName);
  } catch {
    return null;
  }
  const channel = new BroadcastChannel(fullName);

  return {
    get<T>(key: string) {
      return new Promise<T | undefined>((resolve, reject) => {
        const request = database.transaction(RECORDS).objectStore(RECORDS).get(key);
        request.onsuccess = () => resolve(request.result as T | undefined);
        request.onerror = () => reject(request.error);
      });
    },

    update<T>(key: string, change: (value: T | undefined) => T | undefined) {
      return new Promise<T | undefined>((resolve, reject) => {
        const transaction = database.transaction(RECORDS, "readwrite");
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
