import type { RawEvent } from './types.js';

export class MockRpc {
  private readonly sorted: RawEvent[];

  constructor(events: RawEvent[]) {
    this.sorted = [...events].sort((a, b) => {
      if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
      const tA = a.txHash.toLowerCase();
      const tB = b.txHash.toLowerCase();
      if (tA < tB) return -1;
      if (tA > tB) return 1;
      return a.logIndex - b.logIndex;
    });
  }

  getLogs(filter: {
    fromBlock?: number;
    toBlock?: number;
    address?: string | string[];
    topics?: (string | null)[];
  }): RawEvent[] {
    return this.sorted.filter((ev) => {
      if (filter.fromBlock !== undefined && ev.blockNumber < filter.fromBlock) return false;
      if (filter.toBlock !== undefined && ev.blockNumber > filter.toBlock) return false;

      if (filter.address !== undefined) {
        const addrs = Array.isArray(filter.address)
          ? filter.address.map((a) => a.toLowerCase())
          : [filter.address.toLowerCase()];
        if (!addrs.includes(ev.address.toLowerCase())) return false;
      }

      if (filter.topics !== undefined) {
        for (let i = 0; i < filter.topics.length; i++) {
          const ft = filter.topics[i];
          if (ft === null || ft === undefined) continue;
          const evTopic = ev.topics[i];
          if (evTopic === undefined) return false;
          if (ft.toLowerCase() !== evTopic.toLowerCase()) return false;
        }
      }

      return true;
    });
  }
}
