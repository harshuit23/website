import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';

class AsyncLock {
  #tail = Promise.resolve();

  async acquire() {
    const previous = this.#tail;
    let unlock;
    this.#tail = new Promise(resolve => {
      unlock = resolve;
    });
    await previous;
    return unlock;
  }
}

export async function createPGliteDatabase() {
  const instance = new PGlite({ extensions: { btree_gist } });
  await instance.waitReady;
  const lock = new AsyncLock();

  return {
    async query(text, values) {
      const unlock = await lock.acquire();
      try {
        return await instance.query(text, values);
      } finally {
        unlock();
      }
    },
    async connect() {
      const unlock = await lock.acquire();
      let released = false;
      return {
        query: (text, values) => instance.query(text, values),
        exec: text => instance.exec(text),
        release() {
          if (released) return;
          released = true;
          unlock();
        }
      };
    },
    async end() {
      await instance.close();
    }
  };
}
