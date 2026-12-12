// Shared by the sender and the classifier: the sender lease is gone, so the run must stop before any further write.

export class LeaseLostError extends Error {
  constructor() {
    super('The McDo sender lease was lost')
    this.name = 'LeaseLostError'
  }
}
