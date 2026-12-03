/**
 * Fire-and-forget work started by a request (a search, a review, drafting).
 * The request answers at once; the page polls. Tests call idle() to wait
 * until everything started has finished.
 */
function createTasks({ log = console } = {}) {
  const running = new Set();

  function run(name, fn) {
    const p = Promise.resolve()
      .then(fn)
      .catch(e => log.warn(`[task] ${name} failed:`, e.message))
      .finally(() => running.delete(p));
    running.add(p);
    return p;
  }

  async function idle() {
    while (running.size) await Promise.all([...running]);
  }

  return { run, idle, get size() { return running.size; } };
}

module.exports = { createTasks };
