// The progress interface: the tracker reads the course through a provider.
// It touches no page, so any module can import it.

export interface ModuleProgress {
  title: string;
  opened: number;
  total: number;
}

export interface Progress {
  modules: ModuleProgress[];
  boxes: { ticked: number; total: number };
}

export interface ProgressProvider {
  read(): Progress;
  subscribe(changed: () => void): void;
}

let current: ProgressProvider;
const listeners: (() => void)[] = [];

function notify(): void {
  for (const listener of listeners) listener();
}

/** Replaces the provider. The last call wins. */
export function provide(provider: ProgressProvider): void {
  current = provider;
  // A replaced provider may still report changes, which no longer count.
  provider.subscribe(() => {
    if (current === provider) notify();
  });
  notify();
}

export function currentProvider(): ProgressProvider {
  return current;
}

export function onProgress(listener: () => void): void {
  listeners.push(listener);
}
