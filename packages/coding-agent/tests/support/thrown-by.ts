// Bun's `.rejects` blocks inside a callback, and Windows reads no reply of a child until that returns.
export const thrownBy = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error) => error,
  );
