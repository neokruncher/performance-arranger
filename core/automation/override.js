export class ManualOverrideRegistry {
  constructor() {
    this.values = new Map();
  }

  mark(target, value) {
    this.values.set(target, value);
    return value;
  }

  clear(target) {
    return this.values.delete(target);
  }

  clearAll() {
    this.values.clear();
  }

  has(target) {
    return this.values.has(target);
  }

  get(target) {
    return this.values.get(target);
  }

  entries() {
    return this.values.entries();
  }

  get size() {
    return this.values.size;
  }
}

