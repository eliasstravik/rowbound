/** A small FIFO mutex for serializing asynchronous work. */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(operation: () => Promise<T> | T): Promise<T> {
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => current);

    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

/** A mutex registry that allows unrelated keys to run independently. */
export class KeyedMutex {
  private readonly entries = new Map<
    string,
    { mutex: AsyncMutex; users: number }
  >();

  async runExclusive<T>(
    key: string,
    operation: () => Promise<T> | T,
  ): Promise<T> {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { mutex: new AsyncMutex(), users: 0 };
      this.entries.set(key, entry);
    }
    entry.users++;

    try {
      return await entry.mutex.runExclusive(operation);
    } finally {
      entry.users--;
      if (entry.users === 0 && this.entries.get(key) === entry) {
        this.entries.delete(key);
      }
    }
  }
}
