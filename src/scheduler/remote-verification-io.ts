/** Owns transient directory observations and rate reservations; never owns database state. */
export function createRemoteVerificationIO(dependencies: {
  list(path:string):Promise<string[]>;
  now():number;
  sleep(milliseconds:number):Promise<void>;
}) {
  const listings = new Map<string,{expiresAt:number;names:string[]}>();
  const pending = new Map<string, Promise<string[]>>();
  const pathReservations = new Map<string,number>();
  let nextAllowedAt = 0;
  let generation = 0;
  function clearListings() { generation++; listings.clear(); pending.clear(); }
  return {
    clearListings,
    clearPathReservations() { pathReservations.clear(); },
    reset() { clearListings(); pathReservations.clear(); nextAllowedAt=0; },
    async list(path:string) {
      const now = dependencies.now();
      const cached = listings.get(path);
      if (cached && cached.expiresAt > now) return cached.names;
      const existing = pending.get(path);
      if (existing) return existing;
      const current = generation;
      const request = dependencies.list(path);
      pending.set(path, request);
      try {
        const names = await request;
        if (generation === current) {
          listings.delete(path);
          if (listings.size >= 256) listings.delete(listings.keys().next().value!);
          listings.set(path,{expiresAt:now+30_000,names});
        }
        return names;
      } finally {
        if (pending.get(path) === request) pending.delete(path);
      }
    },
    async waitForSlot(rateLimitPerSecond:number,path:string) {
      const interval = Math.max(50,Math.floor(1000/rateLimitPerSecond));
      const now = dependencies.now();
      const allowed = Math.max(nextAllowedAt,pathReservations.get(path)||0);
      const next = Math.max(now,allowed)+interval;
      nextAllowedAt = next;
      pathReservations.set(path,next+Math.floor(interval/2));
      if (allowed > now) await dependencies.sleep(allowed-now);
    },
  };
}
