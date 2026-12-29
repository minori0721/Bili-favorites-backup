export const revision: string;
export function prepareScout(cache: string, target: string, expected?: string,
  wait?: (ms: number) => Promise<void>): Promise<'cache' | 'download'>;
export function installScout(temp: string, expected?: string): Promise<'cache' | 'download'>;
