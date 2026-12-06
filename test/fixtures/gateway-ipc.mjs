// Test-only request/reply transport for the authority, channel and worker ports.
export function connect(endpoint, handlers) {
  const waiting = new Map();
  let nextId = 0;

  endpoint.on('message', async (message) => {
    if (message.method) {
      const { id, method, args } = message;
      try {
        const result = await handlers[method](...args);
        if (endpoint.connected) endpoint.send({ id, result });
      } catch (error) {
        if (endpoint.connected) endpoint.send({ id, error: { message: error.message, code: error.code } });
      }
      return;
    }

    const call = waiting.get(message.id);
    if (message.error !== undefined) call?.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else call?.resolve(message.result);
  });

  endpoint.once('disconnect', () => {
    for (const { reject } of waiting.values()) reject(new Error('IPC disconnected'));
  });

  return async function request(method, args, signal) {
    signal?.throwIfAborted();
    const id = ++nextId;
    const { promise, resolve, reject } = Promise.withResolvers();
    const abort = () => reject(signal.reason);
    waiting.set(id, { resolve, reject });
    signal?.addEventListener('abort', abort, { once: true });
    try {
      endpoint.send({ id, method, args }, (error) => {
        if (error) reject(error);
      });
      return await promise;
    } finally {
      waiting.delete(id);
      signal?.removeEventListener('abort', abort);
    }
  };
}
