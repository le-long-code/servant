export class StoreError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
  }
}

export class VfsError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'VfsError';
    this.code = code;
    this.status = status;
  }
}
