/** A synchronous topic bus for camera / layout ticks, so DOM overlays follow the canvas without a React render. */
export interface FrameBus {
  subscribe(listener: () => void): () => void;
  emit(): void;
}

export function createFrameBus(): FrameBus {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit() {
      listeners.forEach((l) => l());
    },
  };
}
