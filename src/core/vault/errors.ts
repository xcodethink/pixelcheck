/** A secret could not be stored, fetched or filled in; the message says why and what to do. It never has the value. */
export class VaultError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VaultError";
  }
}
